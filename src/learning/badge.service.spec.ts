import { ArtworkStorageService } from '../common/supabase/artwork-storage.service.js';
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
    learning = new LearningService(supabase, badges, new ArtworkStorageService(supabase));
    db.tables.explore_questions = [
      ...['a', 'b', 'c'].map((id) => ({ id: `huruf-${id}`, activity_type: 'object_recognition' })),
      ...['a', 'b', 'c', 'd'].map((id) => ({ id: `hitung-${id}`, activity_type: 'counting' })),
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

  /** Progres Sketch Challenge: satu angka bintang per level. */
  const sketch = (...stars: number[]) => {
    db.tables.user_sketch_challenge_progress = stars.map((high_stars, i) => (
      { user_id: USER, level_id: `level-${i}`, high_stars }));
  };

  it('Penjelajah Cilik butuh semua stage dari ketiga game', async () => {
    const stages = db.tables.explore_questions!.map((q) => q.id as string);
    for (let i = 0; i < 20; i++) attempt('huruf-a');
    attempt('hitung-a', false);
    expect(await badge('penjelajah_cilik')).toMatchObject({ current: 1, target: 11, owned: false });
    stages.slice(1, -1).forEach((id) => attempt(id));
    expect(await badge('penjelajah_cilik')).toMatchObject({ current: 10, owned: false });
    attempt(stages.at(-1)!);
    expect((await badge('penjelajah_cilik')).owned).toBe(true);
  });

  it('Jago Puzzle butuh keempat puzzle, masing-masing 3 kali', async () => {
    for (let i = 0; i < 20; i++) attempt('puzzle-a');
    expect(await badge('jago_puzzle')).toMatchObject({ current: 3, target: 12, owned: false });
    for (let i = 0; i < 3; i++) ['b', 'c', 'd'].forEach((id) => attempt(`puzzle-${id}`));
    expect((await badge('jago_puzzle')).owned).toBe(true);
  });

  it('badge gambar membedakan level selesai dan 3 bintang', async () => {
    sketch(3, 3, 2, 1, 0);
    expect(await badge('pelukis_hebat')).toMatchObject({ current: 4, owned: false });
    expect(await badge('kreatif_banget')).toMatchObject({ current: 2, owned: false });
    sketch(3, 3, 3, 1, 1);
    expect((await badge('pelukis_hebat')).owned).toBe(true);
    expect((await badge('kreatif_banget')).owned).toBe(true);
  });

  it('badge baru dikirim sekali dan tetap dimiliki', async () => {
    sketch(1, 1, 1, 1, 1);
    expect(await badges.takeNew(USER)).toEqual({ new_badges: ['pelukis_hebat'] });
    expect(await badges.takeNew(USER)).toEqual({ new_badges: [] });
    sketch();
    expect((await badge('pelukis_hebat')).owned).toBe(true);
  });

  it('dua pengecekan bersamaan tidak menggandakan popup', async () => {
    sketch(1, 1, 1, 1, 1);
    const results = await Promise.all([badges.takeNew(USER), badges.takeNew(USER)]);
    expect(results.flatMap((r) => r.new_badges)).toEqual(['pelukis_hebat']);
  });

  it('tetap berjalan sebelum migrasi dijalankan', async () => {
    db.missing.add('user_badges').add('user_mission_completions');
    sketch(1, 1, 1, 1, 1);
    expect((await badge('pelukis_hebat')).owned).toBe(true);
    expect(await badges.takeNew(USER)).toEqual({ new_badges: [] });
  });

  it('misi yang sama bisa selesai lagi di hari lain dan dihitung total', async () => {
    db.tables.missions = [
      { id: 'm1', activity_type: 'explore', target_count: 2, sort_order: 1, is_active: true },
    ];
    vi.useFakeTimers({ toFake: ['Date'] });
    for (let day = 1; day <= 20; day++) {
      vi.setSystemTime(new Date(Date.UTC(2026, 11, day, 3)));
      await learning.incrementDailyMissionProgress(USER, 'explore');
      expect(db.tables.user_mission_progress![0]).toMatchObject({ progress_count: 1, status: 'in_progress' });
      await learning.incrementDailyMissionProgress(USER, 'explore');
      await learning.incrementDailyMissionProgress(USER, 'explore');
      expect(db.tables.user_mission_progress![0]).toMatchObject({ progress_count: 2, status: 'completed' });
      expect(await badge('master_misi')).toMatchObject({ current: day, owned: day === 20 });
    }
    expect(db.tables.user_mission_progress).toHaveLength(1);
  });

  it('misi satu game hanya maju dari game itu', async () => {
    const mission = (id: string, activity_type: string, game_key: string | null, sort_order: number) =>
      ({ id, activity_type, game_key, target_count: 5, sort_order, is_active: true });
    db.tables.missions = [
      mission('huruf', 'explore', 'object_recognition', 1),
      mission('puzzle', 'explore', 'puzzle', 2),
      mission('campur', 'mixed', null, 3),
      mission('gambar', 'sketch_challenge', null, 4),
    ];
    const progress = () => Object.fromEntries(
      db.tables.user_mission_progress!.map((r) => [r.mission_id, r.progress_count]));
    await learning.incrementDailyMissionProgress(USER, 'explore', 'puzzle');
    expect(progress()).toEqual({ puzzle: 1, campur: 1 });
    await learning.incrementDailyMissionProgress(USER, 'sketch_challenge');
    expect(progress()).toEqual({ puzzle: 1, campur: 2, gambar: 1 });
  });

  it('tidak melakukan N+1 query saat menghitung semua badge', async () => {
    const fromSpy = vi.spyOn(db, 'from');
    attempt('huruf-a');
    attempt('puzzle-a');
    fromSpy.mockClear();

    await badges.list(USER);
    // 1 user_badges + 1 sketch_progress + 1 stories + 1 mission_completions + 1 explore_questions + 1 explore_attempts
    expect(fromSpy).toHaveBeenCalledTimes(6);
  });
});
