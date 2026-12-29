import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseAdminService } from '../common/supabase/supabase-admin.service.js';
import { BadgeService } from './badge.service.js';
import { LearningService } from './learning.service.js';

type Row = Record<string, any>;

const UNIQUE: Record<string, string[]> = {
  user_badges: ['user_id', 'badge_id'],
  user_mission_progress: ['user_id', 'mission_id'],
  user_mission_completions: ['user_id', 'mission_id', 'completed_on'],
};

/** Supabase tiruan: cukup untuk filter, insert, update, dan unique index. */
class FakeDb {
  tables: Record<string, Row[]> = {};
  missing = new Set<string>();

  from(name: string) {
    const rows = (this.tables[name] ??= []);
    const filters: Array<(row: Row) => boolean> = [];
    const read = (row: Row, key: string) => {
      const [table, column] = key.split('.');
      if (!column) return row[key];
      return this.tables[table!]!.find((q) => q.id === row.question_id)?.[column];
    };
    let limit = Infinity;
    let action = () => rows.filter((r) => filters.every((f) => f(r))).slice(0, limit);
    let error: Row | null = this.missing.has(name) ? { code: 'PGRST205', message: 'missing' } : null;
    const add = (input: Row | Row[], ignore: boolean) => {
      for (const row of [input].flat()) {
        const keys = UNIQUE[name] ?? [];
        if (keys.length && rows.some((r) => keys.every((k) => r[k] === row[k]))) {
          if (!ignore) error = { code: '23505', message: 'duplicate key' };
        } else if (!error) rows.push({ id: `${name}-${rows.length}`, seen_at: null, ...row });
      }
      action = () => [];
    };
    const query: any = {
      select: () => query,
      order: () => query,
      eq: (k: string, v: unknown) => (filters.push((r) => read(r, k) === v), query),
      is: (k: string, v: unknown) => (filters.push((r) => read(r, k) === v), query),
      gt: (k: string, v: any) => (filters.push((r) => read(r, k) > v), query),
      gte: (k: string, v: any) => (filters.push((r) => read(r, k) >= v), query),
      in: (k: string, v: unknown[]) => (filters.push((r) => v.includes(read(r, k))), query),
      limit: (n: number) => ((limit = n), query),
      insert: (row: Row) => (add(row, false), query),
      upsert: (row: Row | Row[]) => (add(row, true), query),
      update: (patch: Row) => {
        action = () => rows.filter((r) => filters.every((f) => f(r))).map((r) => Object.assign(r, patch));
        return query;
      },
      // oxlint-disable-next-line unicorn/no-thenable -- query Supabase memang bisa di-await
      then: (done: any, fail: any) =>
        Promise.resolve(error ? { data: null, error } : { data: action(), error: null }).then(done, fail),
    };
    return query;
  }
}

const USER = 'anak-1';

describe('badge dan misi', () => {
  let db: FakeDb;
  let badges: BadgeService;
  let learning: LearningService;

  beforeEach(() => {
    vi.useRealTimers();
    db = new FakeDb();
    const supabase = { getClient: () => db } as unknown as SupabaseAdminService;
    badges = new BadgeService(supabase);
    learning = new LearningService(supabase, badges);
    db.tables.explore_questions = [
      { id: 'huruf', activity_type: 'object_recognition' },
      { id: 'hitung', activity_type: 'counting' },
      ...['a', 'b', 'c', 'd'].map((id) => ({ id: `puzzle-${id}`, activity_type: 'puzzle' })),
    ];
  });

  const attempt = (question_id: string, is_correct = true) =>
    db.from('explore_attempts').insert({ user_id: USER, question_id, is_correct });
  const badge = async (id: string) =>
    (await badges.list(USER)).items.find((item) => item.id === id)!;

  it('akun baru belum punya badge', async () => {
    expect((await badges.list(USER)).items.filter((b) => b.owned)).toEqual([]);
    expect(await badges.takeNew(USER)).toEqual({ new_badges: [] });
  });

  it('Penjelajah Cilik butuh tiga game berbeda dengan jawaban benar', async () => {
    attempt('huruf'); attempt('huruf'); attempt('hitung'); attempt('puzzle-a', false);
    expect(await badge('penjelajah_cilik')).toMatchObject({ current: 2, owned: false });
    attempt('puzzle-a');
    expect(await badge('penjelajah_cilik')).toMatchObject({ current: 3, owned: true });
  });

  it('Jago Puzzle menghitung stage berbeda, bukan pengulangan', async () => {
    for (let i = 0; i < 5; i++) attempt('puzzle-a');
    expect(await badge('jago_puzzle')).toMatchObject({ current: 1, owned: false });
    ['b', 'c', 'd'].forEach((id) => attempt(`puzzle-${id}`));
    expect((await badge('jago_puzzle')).owned).toBe(true);
  });

  it('badge baru dikirim sekali dan tetap dimiliki', async () => {
    db.tables.user_sketch_challenge_progress = [
      { user_id: USER, level_id: 'bebek', high_stars: 2 },
      { user_id: USER, level_id: 'kucing', high_stars: 0 },
    ];
    expect(await badges.takeNew(USER)).toEqual({ new_badges: ['pelukis_hebat'] });
    expect(await badges.takeNew(USER)).toEqual({ new_badges: [] });
    db.tables.user_sketch_challenge_progress = [];
    expect((await badge('pelukis_hebat')).owned).toBe(true);
  });

  it('dua pengecekan bersamaan tidak menggandakan popup', async () => {
    db.tables.user_sketch_challenge_progress = [{ user_id: USER, level_id: 'bebek', high_stars: 1 }];
    const results = await Promise.all([badges.takeNew(USER), badges.takeNew(USER)]);
    expect(results.flatMap((r) => r.new_badges)).toEqual(['pelukis_hebat']);
  });

  it('tetap berjalan sebelum migrasi dijalankan', async () => {
    db.missing.add('user_badges').add('user_mission_completions');
    db.tables.user_sketch_challenge_progress = [{ user_id: USER, level_id: 'bebek', high_stars: 1 }];
    expect((await badge('pelukis_hebat')).owned).toBe(true);
    expect(await badges.takeNew(USER)).toEqual({ new_badges: [] });
  });

  it('misi yang sama bisa selesai lagi di hari lain dan dihitung total', async () => {
    db.tables.missions = [
      { id: 'm1', activity_type: 'explore', target_count: 2, sort_order: 1, is_active: true },
    ];
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let day = 1; day <= 5; day++) {
      vi.setSystemTime(new Date(`2026-12-0${day}T03:00:00Z`));
      await learning.incrementDailyMissionProgress(USER, 'explore');
      expect(db.tables.user_mission_progress![0]).toMatchObject({ progress_count: 1, status: 'in_progress' });
      await learning.incrementDailyMissionProgress(USER, 'explore');
      await learning.incrementDailyMissionProgress(USER, 'explore');
      expect(db.tables.user_mission_progress![0]).toMatchObject({ progress_count: 2, status: 'completed' });
      expect(await badge('master_misi')).toMatchObject({ current: day, owned: day === 5 });
    }
    expect(db.tables.user_mission_progress).toHaveLength(1);
  });
});
