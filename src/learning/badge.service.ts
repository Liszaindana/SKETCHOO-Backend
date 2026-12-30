import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { SupabaseAdminService } from '../common/supabase/supabase-admin.service.js';

/** Syarat badge. Nama dan gambarnya ada di aplikasi (badge_catalog.dart). */
export const BADGE_TARGETS = {
  /** Semua level Sketch Challenge. */
  pelukis_hebat: 5,
  /** Level berbeda dengan 3 bintang. */
  kreatif_banget: 3,
  /** Semua stage: 3 Kenali Huruf + 4 Hitung Hewan + 4 Susun Gambar. */
  penjelajah_cilik: 11,
  si_jago_cerita: 10,
  master_misi: 20,
  /** 4 puzzle, masing-masing PUZZLE_REPEATS kali. */
  jago_puzzle: 12,
} as const;

const PERFECT_STARS = 3;
const PUZZLE_REPEATS = 3;

export type BadgeId = keyof typeof BADGE_TARGETS;

export type BadgeState = {
  id: BadgeId;
  current: number;
  target: number;
  owned: boolean;
  obtained_at: string | null;
};

const BADGE_IDS = Object.keys(BADGE_TARGETS) as BadgeId[];

/** Tiga game Jelajah Cilik: Kenali Huruf, Hitung Hewan, Susun Gambar. */
const EXPLORE_GAMES = ['object_recognition', 'counting', 'puzzle'];

type DbError = { code?: string; message?: string } | null;

@Injectable()
export class BadgeService {
  private readonly logger = new Logger(BadgeService.name);

  constructor(private readonly supabase: SupabaseAdminService) {}

  async list(userId: string): Promise<{ items: BadgeState[] }> {
    return { items: (await this.evaluate(userId)).items };
  }

  /** Jumlah badge untuk ringkasan profil; gangguan badge tidak menggagalkannya. */
  async countOwned(userId: string): Promise<number> {
    try {
      const { items } = await this.evaluate(userId);
      return items.filter((badge) => badge.owned).length;
    } catch (err) {
      this.logger.warn(`[BADGE] count skipped: ${err}`);
      return 0;
    }
  }

  /** Badge yang belum pernah dirayakan; setiap badge hanya dikembalikan sekali. */
  async takeNew(userId: string): Promise<{ new_badges: string[] }> {
    const { stored } = await this.evaluate(userId);
    if (!stored) return { new_badges: [] };
    // Satu UPDATE bersyarat, jadi dua permintaan bersamaan tidak mendapat
    // badge yang sama.
    const { data, error } = await this.supabase
      .getClient()
      .from('user_badges')
      .update({ seen_at: new Date().toISOString() })
      .eq('user_id', userId)
      .is('seen_at', null)
      .select('badge_id');
    this.throwOnError(error, 'mark-seen');
    return { new_badges: (data ?? []).map((row) => row.badge_id as string) };
  }

  /** Hitung progres dan simpan badge yang baru memenuhi syarat. */
  private async evaluate(userId: string): Promise<{ items: BadgeState[]; stored: boolean }> {
    const db = this.supabase.getClient();
    const { data, error } = await db
      .from('user_badges')
      .select('badge_id, obtained_at')
      .eq('user_id', userId);
    const stored = !this.isMissingTable(error);
    if (stored) this.throwOnError(error, 'owned');
    else this.logger.warn('[BADGE] tabel user_badges belum dimigrasikan');

    const owned = new Map((data ?? []).map((row) => [row.badge_id as string, row.obtained_at as string]));
    const nowIso = new Date().toISOString();

    // Bagikan query tabel yang sama antar-badge agar tidak memicu N+1 atau query ganda.
    let sketchProgressPromise: Promise<Array<{ level_id: string; high_stars: number }>> | null = null;
    const getSketchProgress = () => {
      sketchProgressPromise ??= (async () => {
        const { data: rows, error: sketchError } = await db
          .from('user_sketch_challenge_progress')
          .select('level_id, high_stars')
          .eq('user_id', userId)
          .gte('high_stars', 1)
          .limit(50);
        this.throwOnError(sketchError, 'sketch-progress');
        return (rows ?? []) as Array<{ level_id: string; high_stars: number }>;
      })();
      return sketchProgressPromise;
    };

    const needsPenjelajah = !owned.has('penjelajah_cilik');
    let exploreStatsPromise: Promise<{ penjelajah: number; puzzle: number }> | null = null;
    const getExploreStats = () => {
      exploreStatsPromise ??= this.countExploreStats(
        userId,
        needsPenjelajah ? EXPLORE_GAMES : ['puzzle'],
      );
      return exploreStatsPromise;
    };

    const items = await Promise.all(
      BADGE_IDS.map(async (id): Promise<BadgeState> => {
        const target = BADGE_TARGETS[id];
        const obtainedAt = owned.get(id);
        // Badge yang sudah didapat tidak dihitung ulang dan tidak bisa hilang.
        if (obtainedAt) return { id, current: target, target, owned: true, obtained_at: obtainedAt };
        const current = Math.min(
          target,
          await this.progress(id, userId, getSketchProgress, getExploreStats),
        );
        const reached = current >= target;
        return { id, current, target, owned: reached, obtained_at: reached ? nowIso : null };
      }),
    );

    const earned = items.filter((badge) => badge.owned && !owned.has(badge.id));
    if (stored && earned.length) {
      const { error: saveError } = await db.from('user_badges').upsert(
        earned.map((badge) => ({ user_id: userId, badge_id: badge.id, obtained_at: nowIso })),
        { onConflict: 'user_id,badge_id', ignoreDuplicates: true },
      );
      this.throwOnError(saveError, 'save');
    }
    return { items, stored };
  }

  private async progress(
    id: BadgeId,
    userId: string,
    getSketchProgress: () => Promise<Array<{ level_id: string; high_stars: number }>>,
    getExploreStats: () => Promise<{ penjelajah: number; puzzle: number }>,
  ): Promise<number> {
    const db = this.supabase.getClient();
    const target = BADGE_TARGETS[id];
    switch (id) {
      case 'pelukis_hebat': {
        const rows = await getSketchProgress();
        return rows.length;
      }
      case 'kreatif_banget': {
        const rows = await getSketchProgress();
        return rows.filter((row) => (row.high_stars ?? 0) >= PERFECT_STARS).length;
      }
      case 'si_jago_cerita': {
        const { data, error } = await db.from('stories')
          .select('id').eq('user_id', userId).eq('status', 'completed').limit(target);
        this.throwOnError(error, id);
        return data?.length ?? 0;
      }
      case 'master_misi': {
        const { data, error } = await db.from('user_mission_completions')
          .select('mission_id').eq('user_id', userId).limit(target);
        if (this.isMissingTable(error)) return 0;
        this.throwOnError(error, id);
        return data?.length ?? 0;
      }
      // Stage berbeda; mengulang stage yang sama tidak menambah.
      case 'penjelajah_cilik':
        return (await getExploreStats()).penjelajah;
      // Tiap puzzle dihitung paling banyak PUZZLE_REPEATS kali.
      case 'jago_puzzle':
        return (await getExploreStats()).puzzle;
    }
  }

  /** Hitung jawaban benar sekali jalan untuk menghindari N+1 query ke Supabase. */
  private async countExploreStats(
    userId: string,
    games: string[],
  ): Promise<{ penjelajah: number; puzzle: number }> {
    const db = this.supabase.getClient();
    const { data: questions, error } = await db
      .from('explore_questions')
      .select('id, activity_type')
      .in('activity_type', games)
      .limit(200);
    this.throwOnError(error, 'explore-questions');

    const questionRows = (questions ?? []) as Array<{ id: string; activity_type: string }>;
    if (!questionRows.length) return { penjelajah: 0, puzzle: 0 };

    const questionIds = questionRows.map((q) => q.id);
    const puzzleIds = new Set(
      questionRows.filter((q) => q.activity_type === 'puzzle').map((q) => q.id),
    );

    const { data: attempts, error: attemptError } = await db
      .from('explore_attempts')
      .select('question_id')
      .eq('user_id', userId)
      .eq('is_correct', true)
      .in('question_id', questionIds);
    this.throwOnError(attemptError, 'explore-attempts');

    const counts = new Map<string, number>();
    for (const row of (attempts ?? []) as Array<{ question_id: string }>) {
      const qid = row.question_id;
      counts.set(qid, (counts.get(qid) ?? 0) + 1);
    }

    let penjelajah = 0;
    for (const qid of questionIds) {
      if ((counts.get(qid) ?? 0) >= 1) penjelajah += 1;
    }

    let puzzle = 0;
    for (const qid of puzzleIds) {
      puzzle += Math.min(PUZZLE_REPEATS, counts.get(qid) ?? 0);
    }

    return { penjelajah, puzzle };
  }

  private isMissingTable(error: DbError): boolean {
    return error?.code === 'PGRST205' || error?.code === '42P01';
  }

  private throwOnError(error: DbError, operation: string) {
    if (!error) return;
    this.logger.warn(`[BADGE] ${operation} failed (code=${error.code ?? 'unknown'})`);
    throw new ServiceUnavailableException('Data badge sedang tidak tersedia.');
  }
}
