import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import { createClient, type SupabaseClient, type User } from '@supabase/supabase-js';
import { displayNameOf } from '../common/display-name.js';
import type { UpdateProfileDto } from './dto/update-profile.dto.js';
import { UsernameRegistry } from './username-registry.js';

const RESET_TOKEN_TTL_SECONDS = 300;
const RESET_CODE_TTL_SECONDS = 600;
const RESET_CODE_MAX_ATTEMPTS = 5;
const USER_CACHE_TTL_MS = 30_000;
const USER_CACHE_MAX_ENTRIES = 1_000;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private brevoTransporter?: Transporter;
  private cachedPublicClient?: { cacheKey: string; client: SupabaseClient };
  private cachedAdminClient?: { cacheKey: string; client: SupabaseClient };
  private readonly userCache = new Map<string, { user: User; expiresAt: number }>();
  private readonly inFlightUserLookups = new Map<string, Promise<User>>();

  private readonly usernames = new UsernameRegistry(() => this.adminClient());

  constructor(private readonly config: ConfigService) {}

  async register(input: { name: string; email: string; password: string }) {
    const name = input.name.trim();
    if (!name) throw new BadRequestException('Nama wajib diisi.');
    if (await this.usernames.isTaken(name)) this.throwNameTaken();

    const { data, error } = await this.publicClient().auth.signUp({
      email: this.normalizeEmail(input.email),
      password: input.password,
      options: { data: { name, display_name: name } },
    });

    if (error) {
      if (/already (registered|exists)|user already/i.test(error.message)) {
        throw new ConflictException({
          code: 'EMAIL_ALREADY_REGISTERED',
          message: 'Email sudah terdaftar.',
        });
      }
      this.throwProviderError(error, 'register');
    }
    if (data.user?.identities?.length === 0) {
      throw new ConflictException({
        code: 'EMAIL_ALREADY_REGISTERED',
        message: 'Email sudah terdaftar.',
      });
    }

    return {
      user: this.toPublicUser(data.user ? await this.ensureUsername(data.user) : null),
      requires_email_confirmation: !data.session,
      access_token: data.session?.access_token ?? null,
      message: data.session
        ? 'Akun berhasil dibuat.'
        : 'Akun berhasil dibuat. Cek email untuk verifikasi, lalu masuk.',
    };
  }

  async resendVerification(email: string) {
    const redirectTo =
      this.config.get<string>('SUPABASE_CONFIRM_REDIRECT_URL') ??
      this.config.get<string>('SUPABASE_RESET_REDIRECT_URL');
    const { error } = await this.publicClient().auth.resend({
      type: 'signup',
      email: this.normalizeEmail(email),
      options: redirectTo ? { emailRedirectTo: redirectTo } : undefined,
    });

    if (error?.status === 429) {
      throw new HttpException(
        'Terlalu banyak percobaan. Coba lagi nanti.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (error?.status && error.status >= 500) {
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }

    // Jangan bocorkan status akun: respons tetap sama untuk email terdaftar maupun tidak.
    return {
      message: 'Jika email terdaftar dan belum diverifikasi, tautan verifikasi sudah dikirim ulang.',
    };
  }

  async login(email: string, password: string, portal?: string) {
    const startedAt = performance.now();
    const normalizedEmail = this.normalizeEmail(email);
    this.logger.log(`[AUTH] login start email=${this.maskEmail(normalizedEmail)}`);

    // Supabase Auth melakukan user lookup, bcrypt, dan JWT signing di provider.
    // Backend tidak menerima password hash dan tidak mengakses tabel auth.users langsung.
    const providerStartedAt = performance.now();
    const { data, error } = await this.publicClient().auth.signInWithPassword({
      email: normalizedEmail,
      password,
    });
    const providerDuration = Math.round(performance.now() - providerStartedAt);
    this.logger.log(`[AUTH] provider lookup+bcrypt+jwt duration=${providerDuration}ms`);
    if (error?.status === 429) {
      this.logger.warn(`[AUTH] login failed status=429 total=${Math.round(performance.now() - startedAt)}ms`);
      throw new HttpException('Terlalu banyak percobaan. Coba lagi nanti.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (error?.status && error.status >= 500) {
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }
    if (error?.code === 'email_not_confirmed' ||
        /email not confirmed/i.test(error?.message ?? '')) {
      throw new ForbiddenException({
        code: 'EMAIL_NOT_CONFIRMED',
        message: 'Email belum diverifikasi. Cek inbox dan klik tautan verifikasi, lalu masuk kembali.',
      });
    }
    if (error || !data.session || !data.user) {
      this.logger.warn(`[AUTH] login failed status=401 total=${Math.round(performance.now() - startedAt)}ms`);
      throw new UnauthorizedException('Email atau password salah.');
    }

    this.assertPortalAccess(data.user, portal);

    const totalDuration = Math.round(performance.now() - startedAt);
    this.logger.log(`[AUTH] login total duration=${totalDuration}ms response status=200`);
    return {
      user: this.toPublicUser(await this.ensureUsername(data.user)),
      access_token: data.session.access_token,
      token_type: 'Bearer',
      expires_in: data.session.expires_in,
      refresh_token: data.session.refresh_token,
    };
  }

  async loginWithGoogle(input: {
    id_token: string;
    access_token?: string;
    nonce?: string;
    portal?: string;
  }) {
    let result;
    try {
      result = await this.publicClient().auth.signInWithIdToken({
        provider: 'google',
        token: input.id_token,
        ...(input.access_token ? { access_token: input.access_token } : {}),
        ...(input.nonce ? { nonce: input.nonce } : {}),
      });
    } catch {
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }

    const { data, error } = result;
    if (error?.status === 429) {
      throw new HttpException('Terlalu banyak percobaan. Coba lagi nanti.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (error?.status && error.status >= 500) {
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }
    if (error || !data.session || !data.user) {
      throw new UnauthorizedException('Autentikasi Google gagal. Silakan coba masuk kembali.');
    }

    this.assertPortalAccess(data.user, input.portal);

    return {
      user: this.toPublicUser(await this.ensureUsername(data.user)),
      access_token: data.session.access_token,
      token_type: 'Bearer',
      expires_in: data.session.expires_in,
      refresh_token: data.session.refresh_token,
    };
  }

  async refresh(refreshToken: string, portal?: string) {
    const { data, error } = await this.publicClient().auth.refreshSession({
      refresh_token: refreshToken,
    });
    if (error?.status === 429) {
      throw new HttpException('Terlalu banyak percobaan. Coba lagi nanti.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (error?.status && error.status >= 500) {
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }
    if (error || !data.session || !data.user) {
      throw new UnauthorizedException('Refresh token tidak valid atau kedaluwarsa.');
    }

    this.assertPortalAccess(data.user, portal);

    return {
      user: this.toPublicUser(data.user),
      access_token: data.session.access_token,
      token_type: 'Bearer',
      expires_in: data.session.expires_in,
      refresh_token: data.session.refresh_token,
    };
  }

  async logout(accessToken: string) {
    this.evictUserCache(accessToken);
    const response = await this.authRequest('/logout?scope=global', accessToken, {
      method: 'POST',
    });
    if (!response.ok && response.status !== 204) {
      if (response.status === 401) {
        throw new UnauthorizedException('Access token tidak valid.');
      }
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }
  }

  async getUser(accessToken: string): Promise<User> {
    const cacheKey = this.hashToken(accessToken);
    const now = Date.now();
    const cached = this.userCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAt > now) return cached.user;
      this.userCache.delete(cacheKey);
    }

    const inFlight = this.inFlightUserLookups.get(cacheKey);
    if (inFlight) return inFlight;

    const lookup = this.fetchAndCacheUser(accessToken, cacheKey).finally(() => {
      this.inFlightUserLookups.delete(cacheKey);
    });
    this.inFlightUserLookups.set(cacheKey, lookup);
    return lookup;
  }

  private async fetchAndCacheUser(accessToken: string, cacheKey: string): Promise<User> {
    let result;
    try {
      result = await this.publicClient().auth.getUser(accessToken);
    } catch {
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }
    const { data, error } = result;
    if (error?.status === 429) {
      throw new HttpException('Terlalu banyak percobaan. Coba lagi nanti.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (error?.status && error.status >= 500) {
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }
    if (error || !data.user) {
      throw new UnauthorizedException('Access token tidak valid.');
    }

    this.setUserCache(cacheKey, accessToken, data.user);
    return data.user;
  }

  private throwNameTaken(): never {
    throw new ConflictException({
      code: 'NAME_TAKEN',
      message: 'Nama itu sudah dipakai. Coba nama lain, ya.',
    });
  }

  /**
   * Memberi nama unik pada akun yang belum terdaftar namanya, misalnya login
   * Google pertama. Gagal di sini tidak boleh menggagalkan login.
   */
  private async ensureUsername(user: User): Promise<User> {
    try {
      if ((await this.usernames.keyOf(user.id)) !== null) return user;
      const base = displayNameOf(user.user_metadata) ?? user.email?.split('@')[0] ?? 'Teman';
      const name = await this.usernames.claimAvailable(user.id, base);
      if (user.user_metadata?.display_name === name) return user;
      const { data, error } = await this.adminClient().auth.admin.updateUserById(user.id, {
        user_metadata: { ...user.user_metadata, display_name: name },
      });
      if (error) {
        await this.usernames.restore(user.id, null);
        throw error;
      }
      return data.user;
    } catch (error) {
      this.logger.warn(`username setup failed: ${error instanceof Error ? error.message : 'unknown'}`);
      return user;
    }
  }

  async updateProfile(user: User, accessToken: string, input: UpdateProfileDto) {
    const name = input.name?.trim();
    if (name === '') throw new BadRequestException('Nama wajib diisi.');
    if (name === undefined) return this.saveProfile(accessToken, input);

    const previousKey = await this.usernames.keyOf(user.id);
    if (!(await this.usernames.claim(user.id, name))) this.throwNameTaken();
    try {
      return await this.saveProfile(accessToken, input);
    } catch (error) {
      await this.usernames.restore(user.id, previousKey);
      throw error;
    }
  }

  private async saveProfile(accessToken: string, input: UpdateProfileDto) {
    const dataToUpdate: Record<string, unknown> = {};
    if (input.name !== undefined) {
      dataToUpdate.name = input.name.trim();
      dataToUpdate.display_name = input.name.trim();
    }
    if (input.avatar !== undefined) dataToUpdate.avatar = input.avatar.trim();

    const response = await this.authRequest('/user', accessToken, {
      method: 'PUT',
      body: JSON.stringify({ data: dataToUpdate }),
    });
    if (!response.ok) {
      if (response.status === 401) {
        throw new UnauthorizedException('Access token tidak valid.');
      }
      throw new ServiceUnavailableException('Profil tidak dapat diperbarui saat ini.');
    }

    const user = (await response.json()) as User;
    this.setUserCache(this.hashToken(accessToken), accessToken, user);
    return this.toPublicUser(user);
  }

  /**
   * Mengganti password setelah password lama terbukti benar. Perangkat lain
   * dikeluarkan oleh Supabase; pemanggil memakai token baru yang dikembalikan.
   */
  async changePassword(user: User, accessToken: string, currentPassword: string, newPassword: string) {
    const { data, error } = await this.publicClient().auth.signInWithPassword({
      email: user.email ?? '',
      password: currentPassword,
    });
    if (error?.status === 429) {
      throw new HttpException('Terlalu banyak percobaan. Coba lagi nanti.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (error?.status && error.status >= 500) {
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }
    if (error || !data.session) {
      const providers = user.app_metadata?.providers;
      if (Array.isArray(providers) && !providers.includes('email')) {
        throw new BadRequestException({
          code: 'PASSWORD_NOT_SET',
          message: 'Akun ini masuk lewat Google. Untuk membuat password, keluar lalu pilih Lupa Password.',
        });
      }
      // Bukan 401: aplikasi menganggap 401 sebagai sesi yang habis.
      throw new BadRequestException({
        code: 'CURRENT_PASSWORD_INVALID',
        message: 'Password lama salah.',
      });
    }
    if (currentPassword === newPassword) {
      throw new BadRequestException('Password baru harus berbeda dari password lama.');
    }

    const session = data.session;
    const response = await this.authRequest('/user', session.access_token, {
      method: 'PUT',
      body: JSON.stringify({ password: newPassword }),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error_code?: string; msg?: string };
      this.throwProviderError(
        { status: response.status, code: body.error_code, message: body.msg },
        'password-change',
      );
    }
    this.evictUserCache(accessToken);
    return {
      message: 'Password berhasil diganti.',
      access_token: session.access_token,
      refresh_token: session.refresh_token,
    };
  }

  async forgotPassword(email: string) {
    const normalizedEmail = this.normalizeEmail(email);
    const adminClient = this.adminClient();
    const { data: userId, error } = await adminClient.rpc('find_auth_user_id_by_email', {
      p_email: normalizedEmail,
    });

    // Keep the response indistinguishable when the account does not exist.
    if (error) this.throwProviderError(error, 'recovery-user-lookup');
    if (!userId) {
      return { message: 'Jika email terdaftar, kode verifikasi akan dikirim.' };
    }

    const code = randomInt(0, 10_000).toString().padStart(4, '0');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + RESET_CODE_TTL_SECONDS * 1000).toISOString();
    const { error: removeError } = await adminClient
      .from('password_reset_codes')
      .delete()
      .eq('user_id', userId)
      .is('consumed_at', null);
    if (removeError) this.throwProviderError(removeError, 'recovery-code-store');

    const { data: codeRecord, error: insertError } = await adminClient
      .from('password_reset_codes')
      .insert({
        user_id: userId,
        code_hash: this.hashResetCode(userId, code),
        expires_at: expiresAt,
      })
      .select('id')
      .single();
    if (insertError || !codeRecord) {
      if (insertError) this.throwProviderError(insertError, 'recovery-code-store');
      throw new ServiceUnavailableException('Kode reset tidak dapat dibuat saat ini.');
    }

    try {
      await this.sendResetCode(normalizedEmail, code);
    } catch {
      await adminClient.from('password_reset_codes').delete().eq('id', codeRecord.id);
      throw new ServiceUnavailableException('Email kode reset tidak dapat dikirim saat ini.');
    }

    return {
      message: 'Jika email terdaftar, kode verifikasi akan dikirim.',
    };
  }

  async verifyResetCode(email: string, code: string) {
    const adminClient = this.adminClient();
    const { data: userId, error: userError } = await adminClient.rpc('find_auth_user_id_by_email', {
      p_email: this.normalizeEmail(email),
    });
    if (userError) this.throwProviderError(userError, 'recovery-user-lookup');
    if (!userId) {
      throw new BadRequestException('Kode verifikasi tidak valid atau kedaluwarsa.');
    }

    const now = new Date().toISOString();
    const { data: codeRecord, error: lookupError } = await adminClient
      .from('password_reset_codes')
      .select('id, user_id, code_hash, attempts_count')
      .eq('user_id', userId)
      .is('consumed_at', null)
      .gt('expires_at', now)
      .lt('attempts_count', RESET_CODE_MAX_ATTEMPTS)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (lookupError) this.throwProviderError(lookupError, 'recovery-code-lookup');
    if (!codeRecord) {
      throw new BadRequestException('Kode verifikasi tidak valid atau kedaluwarsa.');
    }

    const expectedHash = Buffer.from(this.hashResetCode(userId, code), 'hex');
    const actualHash = Buffer.from(codeRecord.code_hash, 'hex');
    const isValid = expectedHash.length === actualHash.length && timingSafeEqual(expectedHash, actualHash);
    if (!isValid) {
      const { error: attemptError } = await adminClient.rpc(
        'increment_password_reset_code_attempt',
        { p_code_id: codeRecord.id },
      );
      if (attemptError) this.throwProviderError(attemptError, 'recovery-code-attempt');
      throw new BadRequestException('Kode verifikasi tidak valid atau kedaluwarsa.');
    }

    const { data: consumedCode, error: consumeCodeError } = await adminClient
      .from('password_reset_codes')
      .update({ consumed_at: now })
      .eq('id', codeRecord.id)
      .is('consumed_at', null)
      .gt('expires_at', now)
      .lt('attempts_count', RESET_CODE_MAX_ATTEMPTS)
      .select('user_id')
      .maybeSingle();
    if (consumeCodeError) this.throwProviderError(consumeCodeError, 'recovery-code-consume');
    if (!consumedCode) {
      throw new BadRequestException('Kode verifikasi tidak valid atau kedaluwarsa.');
    }

    const resetToken = randomBytes(32).toString('base64url');
    const { error: storeError } = await adminClient
      .from('password_reset_tokens')
      .delete()
      .eq('user_id', userId)
      .is('consumed_at', null);
    if (storeError) this.throwProviderError(storeError, 'recovery-store');

    const { error: insertError } = await adminClient
      .from('password_reset_tokens')
      .insert({
        user_id: userId,
        token_hash: this.hashToken(resetToken),
        expires_at: new Date(Date.now() + RESET_TOKEN_TTL_SECONDS * 1000).toISOString(),
      });
    if (insertError) this.throwProviderError(insertError, 'recovery-store');

    return { reset_token: resetToken, expires_in: RESET_TOKEN_TTL_SECONDS };
  }

  async resetPassword(resetToken: string, newPassword: string) {
    const adminClient = this.adminClient();
    const now = new Date().toISOString();
    const { data: tokenRecord, error: consumeError } = await adminClient
      .from('password_reset_tokens')
      .update({ consumed_at: now })
      .eq('token_hash', this.hashToken(resetToken))
      .is('consumed_at', null)
      .gt('expires_at', now)
      .select('user_id')
      .maybeSingle();

    if (consumeError) this.throwProviderError(consumeError, 'recovery-store');
    if (!tokenRecord) {
      throw new BadRequestException('Token reset tidak valid, kedaluwarsa, atau sudah dipakai.');
    }

    const { error } = await adminClient.auth.admin.updateUserById(tokenRecord.user_id, {
      password: newPassword,
    });
    if (error) this.throwProviderError(error, 'password-update');

    return { message: 'Password berhasil diubah. Silakan login kembali.' };
  }

  private publicClient(): SupabaseClient {
    const url = this.config.get<string>('SUPABASE_URL');
    const key = this.config.get<string>('SUPABASE_ANON_KEY');
    if (!url || !key) {
      throw new ServiceUnavailableException('Konfigurasi Supabase belum lengkap.');
    }
    const cacheKey = `${url}::${key}`;
    if (this.cachedPublicClient?.cacheKey === cacheKey) {
      return this.cachedPublicClient.client;
    }
    const client = createClient(url, key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    this.cachedPublicClient = { cacheKey, client };
    return client;
  }

  private adminClient(): SupabaseClient {
    const url = this.config.get<string>('SUPABASE_URL');
    const serviceKey =
      this.config.get<string>('SUPABASE_SECRET_KEY') ??
      this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceKey) {
      throw new ServiceUnavailableException(
        'Password reset memerlukan SUPABASE_SECRET_KEY di backend.',
      );
    }
    const cacheKey = `${url}::${serviceKey}`;
    if (this.cachedAdminClient?.cacheKey === cacheKey) {
      return this.cachedAdminClient.client;
    }
    const client = createClient(url, serviceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    this.cachedAdminClient = { cacheKey, client };
    return client;
  }

  private setUserCache(cacheKey: string, accessToken: string, user: User) {
    const now = Date.now();
    const jwtExpMs = this.jwtExpiryMs(accessToken);
    const maxAllowed = jwtExpMs !== null ? Math.min(now + USER_CACHE_TTL_MS, jwtExpMs - 1_000) : now + USER_CACHE_TTL_MS;
    if (maxAllowed <= now) return;

    if (this.userCache.size >= USER_CACHE_MAX_ENTRIES) {
      const oldestKey = this.userCache.keys().next().value;
      if (oldestKey) this.userCache.delete(oldestKey);
    }
    this.userCache.set(cacheKey, { user, expiresAt: maxAllowed });
  }

  private evictUserCache(accessToken: string) {
    this.userCache.delete(this.hashToken(accessToken));
  }

  private jwtExpiryMs(accessToken: string): number | null {
    const parts = accessToken.split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { exp?: unknown };
      return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
    } catch {
      return null;
    }
  }

  private async authRequest(path: string, accessToken: string, init: RequestInit) {
    const url = this.config.get<string>('SUPABASE_URL');
    const key = this.config.get<string>('SUPABASE_ANON_KEY');
    if (!url || !key) {
      throw new ServiceUnavailableException('Konfigurasi Supabase belum lengkap.');
    }
    try {
      return await fetch(`${url.replace(/\/$/, '')}/auth/v1${path}`, {
        ...init,
        headers: {
          apikey: key,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
          ...init.headers,
        },
      });
    } catch {
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }
  }

  toPublicUser(user: User | null) {
    if (!user) throw new ServiceUnavailableException('Supabase tidak mengembalikan data user.');
    const name = displayNameOf(user.user_metadata);
    const avatar = user.user_metadata?.avatar ?? user.user_metadata?.avatar_url ?? null;
    return {
      id: user.id,
      name,
      avatar,
      email: user.email ?? null,
      role: this.resolveRole(user),
      created_at: user.created_at,
    };
  }

  private resolveRole(user: User): string {
    const raw = user.app_metadata?.role;
    return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : 'user';
  }

  assertPortalAccess(user: User, portal?: string) {
    const normalizedPortal = portal?.trim().toLowerCase();
    if (!normalizedPortal) return;

    const role = this.resolveRole(user);
    if (normalizedPortal === 'mobile') {
      if (role !== 'user') {
        throw new ForbiddenException({
          code: 'ROLE_NOT_ALLOWED',
          message: 'Akun admin atau superadmin hanya dapat masuk melalui portal web SKETCHOO.',
        });
      }
      return;
    }

    if (normalizedPortal === 'web') {
      if (role !== 'admin' && role !== 'superadmin') {
        throw new ForbiddenException({
          code: 'ROLE_NOT_ALLOWED',
          message: 'Akun siswa atau pembelajar hanya dapat masuk melalui aplikasi mobile SKETCHOO.',
        });
      }
      return;
    }

    if (normalizedPortal === 'admin' && role !== 'admin') {
      throw new ForbiddenException({
        code: 'ROLE_NOT_ALLOWED',
        message: 'Akses ini khusus untuk akun admin sekolah.',
      });
    }

    if (normalizedPortal === 'superadmin' && role !== 'superadmin') {
      throw new ForbiddenException({
        code: 'ROLE_NOT_ALLOWED',
        message: 'Akses ini khusus untuk akun superadmin.',
      });
    }
  }

  private normalizeEmail(email: string) {
    return email.trim().toLowerCase();
  }

  private maskEmail(email: string) {
    const [local, domain] = email.split('@');
    if (!domain) return '<invalid>';
    return `${local.slice(0, 2)}***@${domain}`;
  }

  private hashToken(token: string) {
    return createHash('sha256').update(token).digest('hex');
  }

  private hashResetCode(userId: string, code: string) {
    const secret =
      this.config.get<string>('RESET_CODE_PEPPER') ??
      this.config.get<string>('SUPABASE_SECRET_KEY') ??
      this.config.get<string>('SUPABASE_SERVICE_ROLE_KEY');
    if (!secret) {
      throw new ServiceUnavailableException('Konfigurasi secret OTP belum lengkap.');
    }
    return createHmac('sha256', secret).update(`${userId}:${code}`).digest('hex');
  }

  private async sendResetCode(email: string, code: string) {
    const senderEmail = this.config.get<string>('BREVO_SENDER_EMAIL');
    const senderName = this.config.get<string>('BREVO_SENDER_NAME') ?? 'SKETCHOO';
    const smtpLogin = this.config.get<string>('BREVO_SMTP_LOGIN');
    const smtpKey = this.config.get<string>('BREVO_SMTP_KEY');
    if (!senderEmail || !smtpLogin || !smtpKey) {
      throw new ServiceUnavailableException('Konfigurasi email Brevo belum lengkap.');
    }

    const port = Number(this.config.get<string>('BREVO_SMTP_PORT') ?? '587');
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new ServiceUnavailableException('Konfigurasi port SMTP Brevo tidak valid.');
    }
    this.brevoTransporter ??= nodemailer.createTransport({
      host: this.config.get<string>('BREVO_SMTP_HOST') ?? 'smtp-relay.brevo.com',
      port,
      secure: port === 465,
      auth: { user: smtpLogin, pass: smtpKey },
    });

    await this.brevoTransporter.sendMail({
      from: { name: senderName, address: senderEmail },
      to: email,
      subject: 'Kode reset password SKETCHOO',
      text: `Kode reset password SKETCHOO kamu: ${code}. Kode berlaku selama 10 menit dan hanya dapat digunakan sekali. Jika kamu tidak meminta reset password, abaikan email ini.`,
      html: `<p>Kode reset password SKETCHOO kamu:</p><p style="font-size:28px;font-weight:700;letter-spacing:8px">${code}</p><p>Kode berlaku selama 10 menit dan hanya dapat digunakan sekali.</p><p>Jika kamu tidak meminta reset password, abaikan email ini.</p>`,
    });
  }

  private throwProviderError(
    error: { status?: number; code?: string; message?: string },
    operation: string,
  ): never {
    const code = error.code?.toLowerCase();
    this.logger.warn(`Supabase auth operation failed (${operation}; status=${error.status ?? 'unknown'}; code=${code ?? 'unknown'})`);

    if (code === 'email_exists' || code === 'user_already_exists') {
      throw new ConflictException({
        code: 'EMAIL_ALREADY_REGISTERED',
        message: 'Email sudah terdaftar.',
      });
    }
    if (code === 'email_address_invalid') {
      throw new UnprocessableEntityException({
        code: 'VALIDATION_ERROR',
        message: 'Gunakan alamat email sungguhan. Domain contoh seperti example.com tidak didukung Supabase.',
      });
    }
    if (error.status === 429) {
      throw new HttpException('Terlalu banyak percobaan. Coba lagi nanti.', HttpStatus.TOO_MANY_REQUESTS);
    }
    if (code === 'weak_password' || code === 'password_too_short') {
      throw new UnprocessableEntityException({
        code: 'VALIDATION_ERROR',
        message: 'Password belum memenuhi kebijakan keamanan Supabase. Gunakan password yang lebih kuat.',
      });
    }
    if (error.status && error.status >= 500) {
      throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
    }
    if (operation === 'register') {
      throw new BadRequestException({
        code: 'INVALID_REQUEST',
        message: 'Supabase menolak pendaftaran. Periksa kebijakan password dan konfigurasi Auth.',
      });
    }
    throw new ServiceUnavailableException('Layanan autentikasi sedang tidak tersedia.');
  }
}
