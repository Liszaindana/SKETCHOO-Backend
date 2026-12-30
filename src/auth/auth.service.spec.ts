import { ForbiddenException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { User } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import { AuthService } from './auth.service.js';

function makeUser(role?: string): User {
  return {
    id: '00000000-0000-0000-0000-000000000001',
    aud: 'authenticated',
    created_at: '2026-01-01T00:00:00.000Z',
    email: 'user@sketchoo.id',
    app_metadata: role ? { role } : {},
    user_metadata: { name: 'Tester' },
  } as unknown as User;
}

describe('AuthService.assertPortalAccess', () => {
  const service = new AuthService(new ConfigService());

  it('allows learner account on mobile portal and rejects on web portal', () => {
    const learner = makeUser();
    expect(() => service.assertPortalAccess(learner, 'mobile')).not.toThrow();
    expect(() => service.assertPortalAccess(learner, 'web')).toThrow(
      ForbiddenException,
    );
    expect(() => service.assertPortalAccess(learner, 'admin')).toThrow(
      ForbiddenException,
    );
    expect(() => service.assertPortalAccess(learner, 'superadmin')).toThrow(
      ForbiddenException,
    );
  });

  it('allows admin account on web/admin portal and rejects on mobile/superadmin', () => {
    const admin = makeUser('admin');
    expect(() => service.assertPortalAccess(admin, 'web')).not.toThrow();
    expect(() => service.assertPortalAccess(admin, 'admin')).not.toThrow();
    expect(() => service.assertPortalAccess(admin, 'mobile')).toThrow(
      ForbiddenException,
    );
    expect(() => service.assertPortalAccess(admin, 'superadmin')).toThrow(
      ForbiddenException,
    );
  });

  it('allows superadmin account on web/superadmin portal and rejects on mobile/admin', () => {
    const superadmin = makeUser('superadmin');
    expect(() => service.assertPortalAccess(superadmin, 'web')).not.toThrow();
    expect(() =>
      service.assertPortalAccess(superadmin, 'superadmin'),
    ).not.toThrow();
    expect(() => service.assertPortalAccess(superadmin, 'mobile')).toThrow(
      ForbiddenException,
    );
    expect(() => service.assertPortalAccess(superadmin, 'admin')).toThrow(
      ForbiddenException,
    );
  });

  it('normalizes role in toPublicUser', () => {
    expect(service.toPublicUser(makeUser()).role).toBe('user');
    expect(service.toPublicUser(makeUser('ADMIN')).role).toBe('admin');
    expect(service.toPublicUser(makeUser('superadmin')).role).toBe(
      'superadmin',
    );
  });

  it('caches and deduplicates getUser lookups and evicts on logout', async () => {
    const config = new ConfigService({
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_ANON_KEY: 'anon-key',
    });
    const cachedService = new AuthService(config);
    const user = makeUser();
    const getUserMock = vi.fn().mockResolvedValue({ data: { user }, error: null });
    const clientSpy = vi
      .spyOn(cachedService as any, 'publicClient')
      .mockReturnValue({ auth: { getUser: getUserMock } });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 204 }));

    const [first, second] = await Promise.all([
      cachedService.getUser('token-123'),
      cachedService.getUser('token-123'),
    ]);
    const third = await cachedService.getUser('token-123');

    expect(first).toBe(user);
    expect(second).toBe(user);
    expect(third).toBe(user);
    expect(getUserMock).toHaveBeenCalledTimes(1);

    await cachedService.logout('token-123');
    await cachedService.getUser('token-123');
    expect(getUserMock).toHaveBeenCalledTimes(2);

    clientSpy.mockRestore();
    fetchSpy.mockRestore();
  });
});

describe('AuthService.changePassword', () => {
  function setup(signIn: unknown, provider: Response = new Response('{}', { status: 200 })) {
    const service = new AuthService(new ConfigService({
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_ANON_KEY: 'anon-key',
    }));
    vi.spyOn(service as any, 'publicClient').mockReturnValue({
      auth: { signInWithPassword: vi.fn().mockResolvedValue(signIn) },
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReset().mockResolvedValue(provider);
    return { service, fetchSpy };
  }
  const session = { access_token: 'baru', refresh_token: 'segar' };
  const signedIn = { data: { session }, error: null };
  const rejected = { data: { session: null }, error: { status: 400, code: 'invalid_credentials' } };

  it('mengganti password memakai sesi baru dan mengembalikan tokennya', async () => {
    const { service, fetchSpy } = setup(signedIn);
    const result = await service.changePassword(makeUser(), 'lama', 'Lama1234', 'Baru1234');
    expect(result).toMatchObject(session);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://example.supabase.co/auth/v1/user');
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer baru' });
    expect(init?.body).toBe(JSON.stringify({ password: 'Baru1234' }));
  });

  it('tidak mengubah apa pun bila password lama salah', async () => {
    const { service, fetchSpy } = setup(rejected);
    await expect(service.changePassword(makeUser(), 't', 'Salah123', 'Baru1234'))
      .rejects.toThrow('Password lama salah.');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('menjelaskan akun Google yang belum punya password', async () => {
    const { service } = setup(rejected);
    const user = { ...makeUser(), app_metadata: { providers: ['google'] } } as User;
    await expect(service.changePassword(user, 't', 'Apa12345', 'Baru1234')).rejects.toThrow(/Google/);
  });

  it('menolak password baru yang sama', async () => {
    const { service, fetchSpy } = setup(signedIn);
    await expect(service.changePassword(makeUser(), 't', 'Sama1234', 'Sama1234')).rejects.toThrow(/berbeda/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('nama dari Profil tidak ditimpa nama Google', () => {
    const { service } = setup(signedIn);
    const user = { ...makeUser(), user_metadata: { name: 'Nama Google', display_name: 'Arka' } } as User;
    expect(service.toPublicUser(user).name).toBe('Arka');
  });
});

describe('AuthService nama unik', () => {
  /** Tabel usernames tiruan yang meniru primary key dan unique(user_id). */
  function setup(rows: Array<{ name_key: string; user_id: string }>, missingTable = false) {
    const missing = missingTable ? { code: 'PGRST205', message: 'tidak ada' } : null;
    const find = (column: 'name_key' | 'user_id', value: string) =>
      rows.find((row) => row[column] === value) ?? null;
    const updateUserById = vi.fn(async (id: string, input: any) => ({
      data: { user: { ...makeUser(), id, user_metadata: input.user_metadata } },
      error: null,
    }));
    const admin = {
      auth: { admin: { updateUserById } },
      from: () => ({
        select: () => ({
          eq: (column: 'name_key' | 'user_id', value: string) => ({
            maybeSingle: async () => ({ data: missing ? null : find(column, value), error: missing }),
          }),
        }),
        upsert: async (row: { name_key: string; user_id: string }) => {
          if (missing) return { error: missing };
          const owner = find('name_key', row.name_key);
          if (owner && owner.user_id !== row.user_id) return { error: { code: '23505' } };
          const own = find('user_id', row.user_id);
          if (own) own.name_key = row.name_key;
          else rows.push({ ...row });
          return { error: null };
        },
        update: (value: { name_key: string }) => ({
          eq: async (_: string, id: string) => {
            find('user_id', id)!.name_key = value.name_key;
            return { error: null };
          },
        }),
      }),
    };
    const service = new AuthService(new ConfigService({
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_ANON_KEY: 'anon-key',
    }));
    const newUser = (id: string, metadata: Record<string, unknown>) =>
      ({ ...makeUser(), id, identities: [{}], user_metadata: metadata }) as unknown as User;
    const signUp = vi.fn(async (input: any) => ({
      data: { user: newUser('baru', input.options.data), session: null }, error: null,
    }));
    const signInWithIdToken = vi.fn(async () => ({
      data: {
        user: newUser('google', { name: 'Pasya' }),
        session: { access_token: 'a', refresh_token: 'r', expires_in: 1 },
      },
      error: null,
    }));
    vi.spyOn(service as any, 'adminClient').mockReturnValue(admin);
    vi.spyOn(service as any, 'publicClient').mockReturnValue({ auth: { signUp, signInWithIdToken } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReset();
    return { service, rows, signUp, fetchSpy, updateUserById, newUser };
  }
  const pasya = () => [{ name_key: 'pasya', user_id: 'lama' }];
  const form = { email: 'baru@sekolah.id', password: 'Baru1234' };

  it('menolak daftar dengan nama yang sudah dipakai, apa pun besar hurufnya', async () => {
    const { service, signUp } = setup(pasya());
    await expect(service.register({ ...form, name: ' PASYA ' })).rejects.toMatchObject({
      status: 409, response: { code: 'NAME_TAKEN' },
    });
    expect(signUp).not.toHaveBeenCalled();
  });

  it('mencatat nama saat daftar', async () => {
    const { service, rows } = setup(pasya());
    await service.register({ ...form, name: 'Budi' });
    expect(rows).toContainEqual({ name_key: 'budi', user_id: 'baru' });
  });

  it('login Google tetap jalan dan mendapat nama bernomor', async () => {
    const { service, rows } = setup(pasya());
    const result = await service.loginWithGoogle({ id_token: 't' });
    expect(result.user?.name).toBe('Pasya 2');
    expect(rows).toContainEqual({ name_key: 'pasya 2', user_id: 'google' });
  });

  it('ganti nama ditolak bila milik orang lain, boleh bila milik sendiri', async () => {
    const { service, rows, fetchSpy, newUser } = setup([...pasya(), { name_key: 'budi', user_id: 'aku' }]);
    const me = newUser('aku', { name: 'budi' });
    await expect(service.updateProfile(me, 't', { name: 'Pasya' })).rejects.toMatchObject({ status: 409 });
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockResolvedValue(new Response(JSON.stringify({ ...me, user_metadata: { display_name: 'BUDI' } })));
    await expect(service.updateProfile(me, 't', { name: 'BUDI' })).resolves.toMatchObject({ name: 'BUDI' });
    expect(rows).toHaveLength(2);
  });

  it('nama lama kembali bila penyimpanan profil gagal', async () => {
    const { service, rows, fetchSpy, newUser } = setup([{ name_key: 'budi', user_id: 'aku' }]);
    fetchSpy.mockResolvedValue(new Response('{}', { status: 500 }));
    await expect(service.updateProfile(newUser('aku', {}), 't', { name: 'Citra' })).rejects.toThrow();
    expect(rows).toEqual([{ name_key: 'budi', user_id: 'aku' }]);
  });

  it('pendaftaran tetap jalan sebelum migrasi dijalankan', async () => {
    const { service } = setup([], true);
    await expect(service.register({ ...form, name: 'Budi' })).resolves.toMatchObject({
      user: { name: 'Budi' },
    });
  });
});
