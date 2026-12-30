import { Injectable, Logger } from '@nestjs/common';
import { SupabaseAdminService } from './supabase-admin.service.js';

const BUCKET = 'artworks';
const SIGNED_URL_SECONDS = 60 * 60;
const UPLOAD_TIMEOUT_MS = 8_000;
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

/**
 * Gambar anak di bucket private. Database menyimpan path-nya; klien hanya
 * menerima URL sementara. Kegagalan di sini tidak boleh menggagalkan
 * penyimpanan hasil belajar, jadi semua method mengembalikan null.
 */
@Injectable()
export class ArtworkStorageService {
  private readonly logger = new Logger(ArtworkStorageService.name);

  constructor(private readonly supabase: SupabaseAdminService) {}

  /** Mengembalikan path untuk disimpan di database, atau null bila gagal. */
  async save(
    userId: string,
    folder: 'sketch-challenge' | 'story',
    id: string,
    file: { buffer: Buffer; mimetype: string },
  ): Promise<string | null> {
    const extension = EXTENSIONS[file.mimetype];
    if (!extension) return null;
    const path = `${userId}/${folder}/${id}.${extension}`;
    let timer: NodeJS.Timeout | undefined;
    try {
      const upload = this.supabase.getClient().storage.from(BUCKET)
        .upload(path, file.buffer, { contentType: file.mimetype, upsert: true });
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), UPLOAD_TIMEOUT_MS);
      });
      const { error } = await Promise.race([upload, timeout]);
      if (error) throw error;
      return path;
    } catch (error) {
      this.logger.warn(`artwork upload failed: ${error instanceof Error ? error.message : error}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Mengubah path menjadi URL sementara. URL lengkap dibiarkan apa adanya. */
  async toUrls(values: Array<string | null | undefined>): Promise<Array<string | null>> {
    const isUrl = (value: string) => /^https?:\/\//.test(value);
    const paths = [...new Set(values.filter((v): v is string => !!v && !isUrl(v)))];
    const signed = new Map<string, string>();
    if (paths.length > 0) {
      try {
        const { data, error } = await this.supabase.getClient().storage.from(BUCKET)
          .createSignedUrls(paths, SIGNED_URL_SECONDS);
        if (error) throw error;
        for (const item of data) {
          if (item.path && item.signedUrl) signed.set(item.path, item.signedUrl);
        }
      } catch (error) {
        this.logger.warn(`artwork sign failed: ${error instanceof Error ? error.message : error}`);
      }
    }
    return values.map((value) => {
      if (!value) return null;
      return isUrl(value) ? value : signed.get(value) ?? null;
    });
  }
}
