import { NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AuthUser } from '../auth/auth.types.js';
import { ArtworkStorageService } from '../common/supabase/artwork-storage.service.js';
import type { SupabaseAdminService } from '../common/supabase/supabase-admin.service.js';
import type { HistoryQueryDto } from './dto/learner-query.dto.js';
import { BadgeService } from './badge.service.js';
import { LearningService } from './learning.service.js';

const SUBMISSION = '11111111-1111-4111-8111-111111111111';
const user = { id: 'anak-1', role: 'student' } as unknown as AuthUser;
const png = { buffer: Buffer.from('png'), mimetype: 'image/png' } as Express.Multer.File;

describe('Cover History', () => {
  let tables: Record<string, any[]>;
  let uploads: string[];
  let storageDown: boolean;
  let learning: LearningService;

  /** Query builder kecil: hanya eq, update, dan pengambilan baris. */
  const from = (table: string) => {
    const filters: Array<[string, unknown]> = [];
    let patch: object | undefined;
    const rows = () => (tables[table] ?? []).filter((r) => filters.every(([k, v]) => (r[k] ?? null) === v));
    const query: any = {
      select: () => query,
      order: () => query,
      limit: () => query,
      update: (value: object) => { patch = value; return query; },
      eq: (key: string, value: unknown) => { filters.push([key, value]); return query; },
      is: (key: string, value: unknown) => { filters.push([key, value]); return query; },
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      // oxlint-disable-next-line unicorn/no-thenable -- meniru query Supabase
      then: (resolve: (value: unknown) => void) => {
        if (patch) rows().forEach((r) => Object.assign(r, patch));
        resolve({ data: rows(), error: null });
      },
    };
    return query;
  };

  beforeEach(() => {
    uploads = [];
    storageDown = false;
    tables = {
      sketch_challenge_submissions: [{
        id: SUBMISSION, user_id: 'anak-1', level_id: 'bebek', stars_earned: 2, score_awarded: 15,
        artwork_image_url: null, created_at: '2026-12-30T03:00:00Z',
      }],
      stories: [{
        id: 'cerita', user_id: 'anak-1', status: 'completed', title: 'Cerita',
        image_url: 'anak-1/story/cerita.jpg', created_at: '2026-12-30T02:00:00Z',
      }],
      explore_attempts: [{
        id: 'jelajah', user_id: 'anak-1', is_correct: true, points_awarded: 5,
        question: { prompt: 'Susun puzzle panda' }, created_at: '2026-12-30T01:00:00Z',
      }],
    };
    const storage = {
      from: () => ({
        upload: async (path: string) => {
          if (storageDown) return { error: new Error('down') };
          uploads.push(path);
          return { error: null };
        },
        createSignedUrls: async (paths: string[]) => storageDown
          ? { data: null, error: new Error('down') }
          : { data: paths.map((path) => ({ path, signedUrl: `https://signed/${path}` })), error: null },
      }),
    };
    const supabase = { getClient: () => ({ from, storage }) } as unknown as SupabaseAdminService;
    learning = new LearningService(supabase, new BadgeService(supabase), new ArtworkStorageService(supabase));
  });

  it('menyimpan gambar lalu menampilkannya sebagai URL sementara', async () => {
    await learning.saveSketchArtwork(user, SUBMISSION, png);
    expect(uploads).toEqual([`anak-1/sketch-challenge/${SUBMISSION}.png`]);

    const { items } = await learning.history(user, {} as HistoryQueryDto);
    expect(items.map((i) => [i.type, i.artwork_image_url, i.stars_earned])).toEqual([
      ['sketch_challenge', `https://signed/anak-1/sketch-challenge/${SUBMISSION}.png`, 2],
      ['story', 'https://signed/anak-1/story/cerita.jpg', undefined],
      ['explore', null, undefined],
    ]);
  });

  it('menolak gambar untuk hasil milik anak lain', async () => {
    const other = { ...user, id: 'anak-2' } as AuthUser;
    await expect(learning.saveSketchArtwork(other, SUBMISSION, png)).rejects.toThrow(NotFoundException);
    expect(uploads).toEqual([]);
  });

  it('riwayat yang dihapus tidak tampil lagi, tetapi datanya tetap ada', async () => {
    await learning.hideHistoryItem(user, 'sketch_challenge', SUBMISSION);
    let { items } = await learning.history(user, {} as HistoryQueryDto);
    expect(items.map((i) => i.type)).toEqual(['story', 'explore']);

    await learning.hideAllHistory(user);
    ({ items } = await learning.history(user, {} as HistoryQueryDto));
    expect(items).toEqual([]);
    expect(tables.sketch_challenge_submissions[0]).toMatchObject({ stars_earned: 2, score_awarded: 15 });
  });

  it('tidak bisa menghapus riwayat anak lain', async () => {
    const other = { ...user, id: 'anak-2' } as AuthUser;
    await expect(learning.hideHistoryItem(other, 'story', 'cerita')).rejects.toThrow(NotFoundException);
    await learning.hideAllHistory(other);
    expect((await learning.history(user, {} as HistoryQueryDto)).items).toHaveLength(3);
  });

  it('jawaban salah tidak masuk riwayat', async () => {
    tables.explore_attempts[0].is_correct = false;
    const { items } = await learning.history(user, {} as HistoryQueryDto);
    expect(items.map((i) => i.type)).not.toContain('explore');
  });

  it('riwayat tetap tampil saat storage bermasalah', async () => {
    storageDown = true;
    const { items } = await learning.history(user, {} as HistoryQueryDto);
    expect(items).toHaveLength(3);
    expect(items[1].artwork_image_url).toBeNull();
  });
});
