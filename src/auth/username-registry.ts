import { Logger, ServiceUnavailableException } from '@nestjs/common';
import type { SupabaseClient } from '@supabase/supabase-js';

const MAX_NAME_LENGTH = 80;
const MAX_NUMBERED_NAMES = 20;

type DbError = { code?: string; message?: string } | null;

/** "Pasya", "pasya", dan " PASYA " adalah nama yang sama. */
export function usernameKey(name: string): string {
  return name.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Daftar nama yang sudah dipakai (tabel `usernames`). Keunikan dijaga primary
 * key di database, jadi dua permintaan bersamaan tidak bisa sama-sama lolos.
 */
export class UsernameRegistry {
  private readonly logger = new Logger(UsernameRegistry.name);

  constructor(private readonly client: () => SupabaseClient) {}

  async isTaken(name: string): Promise<boolean> {
    const { data, error } = await this.client().from('usernames')
      .select('user_id').eq('name_key', usernameKey(name)).maybeSingle();
    if (this.isUnavailable(error)) return false;
    return data !== null;
  }

  /** Nama milik user; `undefined` bila tabelnya belum ada. */
  async keyOf(userId: string): Promise<string | null | undefined> {
    const { data, error } = await this.client().from('usernames')
      .select('name_key').eq('user_id', userId).maybeSingle();
    if (this.isUnavailable(error)) return undefined;
    return (data?.name_key as string | undefined) ?? null;
  }

  /** Mengganti nama milik user. False bila nama dipakai user lain. */
  async claim(userId: string, name: string): Promise<boolean> {
    const { error } = await this.client().from('usernames')
      .upsert({ user_id: userId, name_key: usernameKey(name) }, { onConflict: 'user_id' });
    if (error?.code === '23505') return false;
    this.isUnavailable(error);
    return true;
  }

  /** Mengambil [base], atau "base 2", "base 3", ... bila sudah dipakai. */
  async claimAvailable(userId: string, base: string): Promise<string> {
    for (let number = 1; number <= MAX_NUMBERED_NAMES; number += 1) {
      const candidate = this.withSuffix(base, number === 1 ? '' : ` ${number}`);
      if (await this.claim(userId, candidate)) return candidate;
    }
    const unique = this.withSuffix(base, ` ${userId.slice(0, 8)}`);
    if (await this.claim(userId, unique)) return unique;
    throw new ServiceUnavailableException('Nama belum bisa disimpan. Coba lagi.');
  }

  /** Mengembalikan nama lama setelah penyimpanan profil gagal. */
  async restore(userId: string, previousKey: string | null | undefined): Promise<void> {
    if (previousKey === undefined) return;
    const table = this.client().from('usernames');
    const { error } = previousKey === null
      ? await table.delete().eq('user_id', userId)
      : await table.update({ name_key: previousKey }).eq('user_id', userId);
    if (error) this.logger.warn(`username restore failed: ${error.message}`);
  }

  private withSuffix(base: string, suffix: string): string {
    return `${base.trim().slice(0, MAX_NAME_LENGTH - suffix.length).trim()}${suffix}`;
  }

  /** True bila tabel belum dibuat; kesalahan lain dilempar. */
  private isUnavailable(error: DbError): boolean {
    if (!error) return false;
    if (error.code === '42P01' || error.code === 'PGRST205') {
      this.logger.warn('Tabel usernames belum ada; jalankan migrasi 202612300003.');
      return true;
    }
    this.logger.error(`username query failed: ${error.message}`);
    throw new ServiceUnavailableException('Nama belum bisa diperiksa. Coba lagi.');
  }
}
