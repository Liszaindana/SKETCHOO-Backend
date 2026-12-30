import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AuthUser } from '../auth/auth.types.js';
import { sumBestScores } from '../common/best-scores.js';
import { displayNameOf } from '../common/display-name.js';
import { ArtworkStorageService } from '../common/supabase/artwork-storage.service.js';
import { SupabaseAdminService } from '../common/supabase/supabase-admin.service.js';
import type {
  CompleteSketchChallengeDto,
  CursorPageQueryDto,
  ExploreQuestionQueryDto,
  HistoryQueryDto,
  JoinClassroomDto,
  MissionListQueryDto,
  SketchTemplateQueryDto,
  SubmitExploreAttemptDto,
} from './dto/learner-query.dto.js';
import { BadgeService } from './badge.service.js';
import { evaluateSketch } from './sketch-evaluator.js';
import { getSketchTemplate } from './sketch-templates.js';
import {
  DAILY_MISSION_COUNT,
  missionDate,
  missionDayStartIso,
  selectDailyMissions,
} from './mission-schedule.js';

const EXPLORE_POINTS = 5;
export const HISTORY_TABLES = {
  sketch: 'sketch_submissions',
  sketch_challenge: 'sketch_challenge_submissions',
  explore: 'explore_attempts',
  story: 'stories',
} as const;
export type HistoryType = keyof typeof HISTORY_TABLES;
const MISSIONS_CACHE_TTL_MS = 60_000;
const LEADERBOARD_CACHE_TTL_MS = 15_000;
const EXPLORE_ACTIVITIES = [
  {
    key: 'object_recognition',
    title: 'Pengenalan Objek',
    description: 'Kenali benda di sekitarmu',
  },
  {
    key: 'body_parts',
    title: 'Bagian Tubuh',
    description: 'Kenali mata, hidung, dan telinga',
  },
  {
    key: 'counting',
    title: 'Berhitung',
    description: 'Hitung benda bersama SKETCHOO',
  },
  {
    key: 'puzzle',
    title: 'Susun Gambar',
    description: 'Susun kepingan jadi gambar utuh',
  },
] as const;

type HistoryCursor = { created_at: string; id: string };
type HistoryItem = {
  id: string;
  type: 'sketch' | 'sketch_challenge' | 'explore' | 'story';
  title: string;
  summary: string;
  score: number | null;
  created_at: string;
  artwork_image_url?: string | null;
  stars_earned?: number;
};

@Injectable()
export class LearningService {
  private readonly logger = new Logger(LearningService.name);
  private missionsCache?: { rows: any[]; expiresAt: number };
  private inFlightMissions?: Promise<any[]>;
  private leaderboardCache?: {
    scores: Array<[string, number]>;
    profileMap: Map<string, { name: string; avatar: string | null }>;
    expiresAt: number;
  };
  private inFlightLeaderboard?: Promise<{
    scores: Array<[string, number]>;
    profileMap: Map<string, { name: string; avatar: string | null }>;
  }>;

  constructor(
    private readonly supabase: SupabaseAdminService,
    private readonly badges: BadgeService,
    private readonly artworks: ArtworkStorageService,
  ) {}

  async dashboard(user: AuthUser) {
    this.requireLearner(user);
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const todayIso = today.toISOString();
    const missionDayStart = missionDayStartIso(missionDate());
    const db = this.supabase.getClient();
    const [
      sketchesToday,
      attempts,
      stories,
      completedMissions,
      missionPage,
      rewards,
      storiesCreated,
      sketchesCompleted,
    ] = await Promise.all([
      this.countSketches(user.id, todayIso),
      db.from('explore_attempts').select('id', { count: 'exact', head: true })
        .eq('user_id', user.id).gte('created_at', todayIso),
      db.from('stories').select('id', { count: 'exact', head: true })
        .eq('user_id', user.id).eq('status', 'completed').gte('created_at', todayIso),
      db.from('user_mission_progress').select('id', { count: 'exact', head: true })
        .eq('user_id', user.id).eq('status', 'completed').gte('updated_at', missionDayStart),
      this.listMissions(user, { limit: 3 }),
      this.rewards(user.id),
      this.countStories(user.id),
      this.countSketches(user.id),
    ]);
    this.throwOnError(attempts.error, 'dashboard-explore-count');
    this.throwOnError(stories.error, 'dashboard-story-count');
    this.throwOnError(completedMissions.error, 'dashboard-mission-count');

    const completedToday = sketchesToday + (attempts.count ?? 0) + (stories.count ?? 0);
    return {
      greeting_name: this.displayName(user),
      daily_adventure: {
        completed_activities: completedToday,
        description: `Kamu sudah menyelesaikan ${completedToday} permainan hari ini`,
      },
      feature_cards: [
        { key: 'sketch_challenge', title: 'Sketch Challenge', description: 'Latih motorik halusmu', route: '/sketch-challenge' },
        { key: 'explore', title: 'Jelajah Cilik', description: 'Kenali benda di sekitarmu', route: '/explore' },
        { key: 'sketch_to_story', title: 'Sketch-to-Story', description: 'Ubah gambarmu jadi cerita', route: '/sketch-to-story' },
      ],
      missions: missionPage.items,
      stats: {
        completed_missions: completedMissions.count ?? 0,
        total_points: rewards.exp,
        total_stars: rewards.stars,
        stories_created: storiesCreated,
        sketches_completed: sketchesCompleted,
      },
    };
  }

  async listMissions(user: AuthUser, query: MissionListQueryDto) {
    this.requireLearner(user);
    const db = this.supabase.getClient();
    const limit = query.limit ?? DAILY_MISSION_COUNT;
    const date = missionDate();
    const dayStart = missionDayStartIso(date);

    const data = await this.getActiveMissions();
    const daily = selectDailyMissions(data, date).slice(0, limit);
    const progress = new Map<string, { progress_count?: number; status?: string; completed_at?: string | null }>();
    if (daily.length) {
      // Hanya progres hari ini yang dihitung; misi otomatis "reset" tiap hari.
      const { data: progressRows, error: progressError } = await db.from('user_mission_progress')
        .select('mission_id, progress_count, status, completed_at')
        .eq('user_id', user.id)
        .in('mission_id', daily.map((mission) => mission.id))
        .gte('updated_at', dayStart);
      this.throwOnError(progressError, 'mission-progress-list');
      for (const row of progressRows ?? []) {
        progress.set(row.mission_id as string, row);
      }
    }

    const items = daily
      .map((mission) => {
        const saved = progress.get(mission.id);
        return {
          id: mission.id,
          title: mission.title,
          description: mission.description,
          activity_type: mission.activity_type,
          game_key: mission.game_key ?? null,
          progress: saved?.progress_count ?? 0,
          target: mission.target_count,
          reward_points: mission.reward_points,
          status: saved?.status ?? 'not_started',
          icon_key: mission.icon_key,
          completed_at: saved?.completed_at ?? null,
        };
      })
      .filter((item) => !query.status || item.status === query.status);

    return { items, mission_date: date, next_cursor: null };
  }

  async listSketchTemplates(user: AuthUser, query: SketchTemplateQueryDto) {
    this.requireLearner(user);
    let request = this.supabase.getClient().from('sketch_templates')
      .select('id, title, category, image_url, difficulty')
      .eq('is_active', true).order('id', { ascending: true })
      .limit((query.limit ?? 25) + 1);
    if (query.cursor) request = request.gt('id', query.cursor);
    if (query.category) request = request.eq('category', query.category.trim());
    if (query.difficulty) request = request.eq('difficulty', query.difficulty);
    const { data, error } = await request;
    this.throwOnError(error, 'sketch-template-list');
    const rows = data ?? [];
    const hasMore = rows.length > (query.limit ?? 25);
    const items = hasMore ? rows.slice(0, query.limit ?? 25) : rows;
    return { items, next_cursor: hasMore ? items.at(-1)?.id ?? null : null };
  }

  async listSketchSubmissions(user: AuthUser, query: CursorPageQueryDto) {
    this.requireLearner(user);
    let request = this.supabase.getClient().from('sketch_submissions')
      .select('id, template_id, image_url, similarity_score, feedback, created_at')
      .eq('user_id', user.id).order('id', { ascending: true })
      .limit((query.limit ?? 25) + 1);
    if (query.cursor) request = request.gt('id', query.cursor);
    const { data, error } = await request;
    this.throwOnError(error, 'sketch-submission-list');
    const rows = data ?? [];
    const hasMore = rows.length > (query.limit ?? 25);
    const items = hasMore ? rows.slice(0, query.limit ?? 25) : rows;
    return { items, next_cursor: hasMore ? items.at(-1)?.id ?? null : null };
  }

  exploreActivities(user: AuthUser) {
    this.requireLearner(user);
    return { items: EXPLORE_ACTIVITIES };
  }

  async listExploreQuestions(user: AuthUser, query: ExploreQuestionQueryDto) {
    this.requireLearner(user);
    let request = this.supabase.getClient().from('explore_questions')
      .select('id, activity_type, prompt, options, image_url, difficulty')
      .eq('is_active', true).eq('activity_type', query.activity_type)
      .order('id', { ascending: true }).limit((query.limit ?? 25) + 1);
    if (query.cursor) request = request.gt('id', query.cursor);
    if (query.difficulty) request = request.eq('difficulty', query.difficulty);
    const { data, error } = await request;
    this.throwOnError(error, 'explore-question-list');
    const rows = data ?? [];
    const hasMore = rows.length > (query.limit ?? 25);
    const items = hasMore ? rows.slice(0, query.limit ?? 25) : rows;
    return { items, next_cursor: hasMore ? items.at(-1)?.id ?? null : null };
  }

  async submitExploreAttempt(user: AuthUser, input: SubmitExploreAttemptDto) {
    this.requireLearner(user);
    const db = this.supabase.getClient();
    const { data: question, error: questionError } = await db.from('explore_questions')
      .select('id, activity_type, prompt, options, correct_answer')
      .eq('id', input.question_id).eq('is_active', true).maybeSingle();
    this.throwOnError(questionError, 'explore-attempt-question');
    if (!question) throw new NotFoundException('Soal tidak ditemukan atau tidak aktif.');

    const answer = input.answer.trim();
    const isCorrect = answer === question.correct_answer;
    const pointsAwarded = isCorrect ? EXPLORE_POINTS : 0;
    const options = Array.isArray(question.options) ? question.options as Array<{ key?: string; label?: string }> : [];
    const correctAnswerLabel = options.find((option) => option.key === question.correct_answer)?.label ?? null;
    const { data, error } = await db.from('explore_attempts').insert({
      user_id: user.id,
      question_id: question.id,
      answer,
      is_correct: isCorrect,
      points_awarded: pointsAwarded,
    }).select('id, created_at').single();
    this.throwOnError(error, 'explore-attempt-create');
    if (!data) throw new ServiceUnavailableException('Jawaban tidak berhasil disimpan.');
    if (isCorrect) {
      await this.incrementDailyMissionProgress(user.id, 'explore', question.activity_type);
    }
    return {
      attempt_id: data.id,
      is_correct: isCorrect,
      feedback: isCorrect ? 'Hebat! Jawabanmu benar.' : 'Belum tepat. Coba lagi di permainan berikutnya.',
      points_awarded: pointsAwarded,
      correct_answer_label: correctAnswerLabel,
      created_at: data.created_at,
    };
  }

  async listStories(user: AuthUser, query: CursorPageQueryDto) {
    this.requireLearner(user);
    let request = this.supabase.getClient().from('stories')
      .select('id, status, title, detected_object, image_url, created_at')
      .eq('user_id', user.id).order('id', { ascending: true })
      .limit((query.limit ?? 25) + 1);
    if (query.cursor) request = request.gt('id', query.cursor);
    const { data, error } = await request;
    this.throwOnError(error, 'story-list');
    const rows = data ?? [];
    const hasMore = rows.length > (query.limit ?? 25);
    const items = hasMore ? rows.slice(0, query.limit ?? 25) : rows;
    const images = await this.artworks.toUrls(items.map((item) => item.image_url));
    return {
      items: items.map((item, index) => ({ ...item, image_url: images[index] })),
      next_cursor: hasMore ? items.at(-1)?.id ?? null : null,
    };
  }

  async getStory(user: AuthUser, storyId: string) {
    this.requireLearner(user);
    const { data, error } = await this.supabase.getClient().from('stories')
      .select('id, status, title, story_text, detected_object, image_url, created_at')
      .eq('id', storyId).eq('user_id', user.id).maybeSingle();
    this.throwOnError(error, 'story-get');
    if (!data) throw new NotFoundException('Cerita tidak ditemukan atau tidak dapat diakses.');
    const [imageUrl] = await this.artworks.toUrls([data.image_url]);
    return { ...data, image_url: imageUrl };
  }

  async history(user: AuthUser, query: HistoryQueryDto) {
    this.requireLearner(user);
    const cursor = this.decodeHistoryCursor(query.cursor);
    const types = query.type
      ? [query.type]
      : ['sketch', 'sketch_challenge', 'explore', 'story'] as const;
    const pages = await Promise.all(types.map((type) => this.historyPage(user.id, type, query.limit ?? 25, cursor)));
    const all = pages.flat().sort((left, right) =>
      right.created_at.localeCompare(left.created_at) || right.id.localeCompare(left.id),
    );
    const hasMore = all.length > (query.limit ?? 25);
    const items = hasMore ? all.slice(0, query.limit ?? 25) : all;
    const last = items.at(-1);
    const covers = await this.artworks.toUrls(items.map((item) => item.artwork_image_url));
    return {
      items: items.map((item, index) => ({ ...item, artwork_image_url: covers[index] })),
      next_cursor: hasMore && last
        ? Buffer.from(JSON.stringify({ created_at: last.created_at, id: last.id }), 'utf8').toString('base64url')
        : null,
    };
  }

  async progressSummary(user: AuthUser) {
    this.requireLearner(user);
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    const todayIso = today.toISOString();
    const missionDayStart = missionDayStartIso(missionDate());
    const db = this.supabase.getClient();
    const [
      sketchCount,
      storyCount,
      badgesUnlocked,
      completedMissions,
      rewards,
      todaySketch,
      todayExplore,
      todayStory,
    ] = await Promise.all([
      this.countSketches(user.id),
      this.countStories(user.id),
      this.badges.countOwned(user.id),
      db.from('user_mission_progress').select('id', { count: 'exact', head: true })
        .eq('user_id', user.id).eq('status', 'completed').gte('updated_at', missionDayStart),
      this.rewards(user.id),
      this.countSketches(user.id, todayIso),
      this.countSince('explore_attempts', user.id, todayIso),
      this.countSince('stories', user.id, todayIso, 'completed'),
    ]);
    this.throwOnError(completedMissions.error, 'progress-mission-count');
    return {
      completed_activities_today: todaySketch + todayExplore + todayStory,
      completed_missions: completedMissions.count ?? 0,
      total_points: rewards.exp,
      total_stars: rewards.stars,
      sketches_completed: sketchCount,
      stories_created: storyCount,
      badges_unlocked: badgesUnlocked,
    };
  }

  async listBadges(user: AuthUser) {
    this.requireLearner(user);
    return this.badges.list(user.id);
  }

  async takeNewBadges(user: AuthUser) {
    this.requireLearner(user);
    return this.badges.takeNew(user.id);
  }

  /** Menyembunyikan satu riwayat; bintang dan EXP tidak berubah. */
  async hideHistoryItem(user: AuthUser, type: HistoryType, id: string) {
    this.requireLearner(user);
    const { data, error } = await this.supabase.getClient().from(HISTORY_TABLES[type])
      .update({ hidden_at: new Date().toISOString() })
      .eq('id', id).eq('user_id', user.id).select('id');
    this.throwOnError(error, 'history-hide');
    if (!data?.length) throw new NotFoundException('Riwayat tidak ditemukan.');
    return { success: true };
  }

  /** Mengosongkan seluruh History milik user. */
  async hideAllHistory(user: AuthUser) {
    this.requireLearner(user);
    const db = this.supabase.getClient();
    const hidden_at = new Date().toISOString();
    const results = await Promise.all(Object.values(HISTORY_TABLES).map((table) =>
      db.from(table).update({ hidden_at }).eq('user_id', user.id).is('hidden_at', null)));
    for (const { error } of results) this.throwOnError(error, 'history-hide-all');
    return { success: true };
  }

  private async historyPage(
    userId: string,
    type: HistoryType,
    limit: number,
    cursor?: HistoryCursor,
  ): Promise<HistoryItem[]> {
    const db = this.supabase.getClient();
    const selects = {
      sketch: 'id, template_id, similarity_score, feedback, created_at, template:sketch_templates(title)',
      sketch_challenge: 'id, level_id, stars_earned, score_awarded, feedback_message, artwork_image_url, created_at',
      explore: 'id, is_correct, points_awarded, created_at, question:explore_questions(prompt)',
      story: 'id, status, title, detected_object, image_url, created_at',
    } as const;
    const load = (onlyVisible: boolean) => {
      let request = (db as any).from(HISTORY_TABLES[type])
        .select(selects[type]).eq('user_id', userId)
        .order('created_at', { ascending: false }).order('id', { ascending: false })
        .limit(limit + 1);
      if (onlyVisible) request = request.is('hidden_at', null);
      // Jawaban salah bukan karya.
      if (type === 'explore') request = request.eq('is_correct', true);
      if (cursor) {
        request = request.or(`created_at.lt.${cursor.created_at},and(created_at.eq.${cursor.created_at},id.lt.${cursor.id})`);
      }
      return request;
    };
    let { data, error } = await load(true);
    // Sebelum migrasi 202612300004, riwayat tetap harus tampil.
    if (this.isMissingColumn(error, 'hidden_at')) ({ data, error } = await load(false));
    this.throwOnError(error, `history-${type}`);
    return (data ?? []).map((row: any): HistoryItem => {
      if (type === 'sketch') {
        const template = row.template as { title?: string } | null;
        return {
          id: row.id,
          type,
          title: template?.title ?? 'Tantangan menggambar',
          summary: row.feedback ?? (row.similarity_score === null ? 'Tantangan diselesaikan' : `Kemiripan ${row.similarity_score}%`),
          score: row.similarity_score,
          created_at: row.created_at,
        };
      }
      if (type === 'sketch_challenge') {
        return {
          id: row.id,
          type,
          title: row.level_id,
          summary: row.feedback_message ?? 'Tantangan diselesaikan',
          score: row.score_awarded ?? 0,
          created_at: row.created_at,
          artwork_image_url: row.artwork_image_url ?? null,
          stars_earned: row.stars_earned ?? 0,
        };
      }
      if (type === 'explore') {
        const question = row.question as { prompt?: string } | null;
        return {
          id: row.id,
          type,
          title: question?.prompt ?? 'Permainan Jelajah Cilik',
          summary: row.is_correct ? 'Jawaban benar' : 'Jawaban belum tepat',
          score: row.points_awarded,
          created_at: row.created_at,
        };
      }
      return {
        id: row.id,
        type,
        title: row.title ?? row.detected_object ?? 'Cerita SKETCHOO',
        summary: row.status === 'completed' ? 'Cerita berhasil dibuat' : `Status: ${row.status}`,
        score: null,
        created_at: row.created_at,
        artwork_image_url: row.image_url ?? null,
      };
    });
  }

  private decodeHistoryCursor(cursor?: string): HistoryCursor | undefined {
    if (!cursor) return undefined;
    try {
      const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as HistoryCursor;
      if (!decoded.created_at || !Number.isFinite(Date.parse(decoded.created_at)) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(decoded.id)) {
        throw new Error('invalid cursor');
      }
      return decoded;
    } catch {
      throw new BadRequestException('Cursor riwayat tidak valid.');
    }
  }

  /** Gambar dari template lama ditambah Sketch Challenge yang dapat bintang. */
  private async countSketches(userId: string, since?: string) {
    let challenges = this.supabase.getClient().from('sketch_challenge_submissions')
      .select('id', { count: 'exact', head: true }).eq('user_id', userId).gt('stars_earned', 0);
    if (since) challenges = challenges.gte('created_at', since);
    const [legacyCount, { count, error }] = await Promise.all([
      since
        ? this.countSince('sketch_submissions', userId, since)
        : this.countTable('sketch_submissions', userId),
      challenges,
    ]);
    this.throwOnError(error, 'count-sketch-challenge');
    return legacyCount + (count ?? 0);
  }

  private async countStories(userId: string) {
    return this.countTable('stories', userId, 'completed');
  }

  private async countTable(table: 'sketch_submissions' | 'explore_attempts' | 'stories', userId: string, status?: string) {
    let request = this.supabase.getClient().from(table).select('id', { count: 'exact', head: true }).eq('user_id', userId);
    if (status) request = request.eq('status', status);
    const { count, error } = await request;
    this.throwOnError(error, `count-${table}`);
    return count ?? 0;
  }

  private async countSince(table: 'sketch_submissions' | 'explore_attempts' | 'stories', userId: string, since: string, status?: string) {
    let request = this.supabase.getClient().from(table).select('id', { count: 'exact', head: true })
      .eq('user_id', userId).gte('created_at', since);
    if (status) request = request.eq('status', status);
    const { count, error } = await request;
    this.throwOnError(error, `count-today-${table}`);
    return count ?? 0;
  }

  private displayName(user: AuthUser) {
    const name = displayNameOf(user.user_metadata);
    if (typeof name === 'string' && name.trim()) return name.trim();
    return user.email?.split('@')[0] ?? 'Teman';
  }

  // ---------------------------------------------------------------------------
  // Sketch Challenge
  // ---------------------------------------------------------------------------

  /** Urutan level canonical; juga dipakai untuk fallback in-memory. */
  private static readonly SKETCH_LEVELS = [
    { id: 'bebek',     level_number: 1, title: 'Bebek',     subtitle: 'Sampai 20 EXP' },
    { id: 'kucing',    level_number: 2, title: 'Kucing',    subtitle: 'Sampai 20 EXP' },
    { id: 'ikan',      level_number: 3, title: 'Ikan',      subtitle: 'Sampai 20 EXP' },
    { id: 'kupu_kupu', level_number: 4, title: 'Kupu-Kupu', subtitle: 'Sampai 20 EXP' },
    { id: 'kura_kura', level_number: 5, title: 'Kura-Kura', subtitle: 'Sampai 20 EXP' },
  ] as const;

  async listSketchChallengeLevels(user: AuthUser) {
    this.requireLearner(user);
    const db = this.supabase.getClient();

    // Ambil data level dan progres user sekaligus
    const [levelsRes, progressRes] = await Promise.all([
      db.from('sketch_challenge_levels')
        .select('id, level_number, title, subtitle')
        .eq('is_active', true)
        .order('level_number', { ascending: true }),
      db.from('user_sketch_challenge_progress')
        .select('level_id, status, high_stars')
        .eq('user_id', user.id),
    ]);

    // Tabel belum dibuat → gunakan fallback in-memory (sebelum migrasi dijalankan)
    // ponytail: fallback ini mati otomatis begitu migrasi Supabase dijalankan
    const levels =
      levelsRes.error
        ? ([...LearningService.SKETCH_LEVELS] as Array<{ id: string; level_number: number; title: string; subtitle: string }>)
        : (levelsRes.data ?? []);

    const progressMap = new Map<string, { status: string; high_stars: number }>();
    if (!progressRes.error) {
      for (const row of progressRes.data ?? []) {
        progressMap.set(row.level_id, { status: row.status, high_stars: row.high_stars });
      }
    }

    // Level pertama default active kalau user belum punya record progres sama sekali
    const hasAnyProgress = progressMap.size > 0;

    return {
      levels: levels.map((lv, idx) => {
        const prog = progressMap.get(lv.id);
        let status: string;
        if (prog) {
          status = prog.status;
        } else if (!hasAnyProgress && idx === 0) {
          status = 'active';
        } else {
          status = 'locked';
        }
        return {
          id: lv.id,
          level_number: lv.level_number,
          title: lv.title,
          subtitle: lv.subtitle,
          status,
          high_stars: prog?.high_stars ?? 0,
        };
      }),
    };
  }

  async completeSketchChallenge(user: AuthUser, input: CompleteSketchChallengeDto) {
    this.requireLearner(user);
    const db = this.supabase.getClient();

    // Validasi level ada
    const levels = [...LearningService.SKETCH_LEVELS];
    const currentIdx = levels.findIndex((l) => l.id === input.level_id);
    if (currentIdx === -1) throw new BadRequestException(`level_id '${input.level_id}' tidak valid.`);

    const template = getSketchTemplate(input.level_id);
    if (!template) {
      throw new ServiceUnavailableException('Template gambar level ini belum tersedia.');
    }

    // Klien baru mengirim strokes. Klien lama tidak mengirim data bentuk,
    // jadi tidak boleh mendapat bintang hanya dari durasi/jumlah coretan.
    const evaluation = Array.isArray(input.strokes)
      ? evaluateSketch(input.strokes, template)
      : {
          stars: 0 as const,
          score: 0 as const,
          precision: 0,
          coverage: 0,
          f1: 0,
          majorPartCoverage: 0,
          feedback: 'Perbarui aplikasi SKETCHOO untuk mendapatkan penilaian gambar.',
        };

    const attemptStars = evaluation.stars;
    const attemptScore = evaluation.score;
    const nextLevel = attemptStars > 0 ? levels[currentIdx + 1] ?? null : null;

    // Baca progres lama tanpa menimpa rekor yang sudah lebih tinggi.
    const existingProg = await db
      .from('user_sketch_challenge_progress')
      .select('status, high_stars, high_score, attempts_count, last_artwork_url, completed_at')
      .eq('user_id', user.id)
      .eq('level_id', input.level_id)
      .maybeSingle();

    if (existingProg.error) {
      this.logger.error(`[SKETCH] progress-read failed: ${existingProg.error.message}`);
      throw new ServiceUnavailableException('Hasil gambar belum tersimpan. Coba lagi.');
    }

    const prevStatus = existingProg.data?.status as string | undefined;
    const prevHighStars = existingProg.data?.high_stars ?? 0;
    const prevHighScore = existingProg.data?.high_score ?? 0;
    const prevAttempts = existingProg.data?.attempts_count ?? 0;
    const nowIso = new Date().toISOString();

    const newHighStars = Math.max(prevHighStars, attemptStars);
    const newHighScore = Math.max(prevHighScore, attemptScore);

    // Percobaan 0 bintang tetap menambah attempts_count, tetapi tidak
    // menurunkan status/rekor dan tidak membuka level berikutnya.
    const progressPayload = {
      user_id: user.id,
      level_id: input.level_id,
      status: attemptStars > 0 ? 'completed' : prevStatus === 'completed' ? 'completed' : 'active',
      high_stars: newHighStars,
      high_score: newHighScore,
      attempts_count: prevAttempts + 1,
      last_artwork_url: attemptStars > 0
        ? input.artwork_image_url ?? null
        : existingProg.data?.last_artwork_url ?? null,
      completed_at: attemptStars > 0 ? nowIso : existingProg.data?.completed_at ?? null,
    };

    const upsertCurrentProg = db
      .from('user_sketch_challenge_progress')
      .upsert(progressPayload, { onConflict: 'user_id,level_id' });

    const insertSubmission = db.from('sketch_challenge_submissions').insert({
      user_id: user.id,
      level_id: input.level_id,
      stroke_count: input.stroke_count,
      total_points: input.total_points,
      duration_seconds: input.duration_seconds,
      stars_earned: attemptStars,
      score_awarded: attemptScore,
      artwork_image_url: input.artwork_image_url ?? null,
      feedback_message: evaluation.feedback,
    }).select('id').maybeSingle();

    const [progressResult, submissionResult] = await Promise.all([
      upsertCurrentProg,
      insertSubmission,
    ]);

    if (progressResult.error) {
      this.logger.error(`[SKETCH] progress-save failed: ${progressResult.error.message}`);
      throw new ServiceUnavailableException('Hasil gambar belum tersimpan. Coba lagi.');
    }

    if (submissionResult.error) {
      // Database lama membatasi stars_earned 1–3. Setelah migrasi
      // 202611300001 dijalankan, percobaan 0 bintang ikut tersimpan.
      const isZeroStarConstraint =
        attemptStars === 0 &&
        submissionResult.error.code === '23514' &&
        (submissionResult.error.message ?? '').includes('stars_earned');
      if (!isZeroStarConstraint) {
        this.logger.error(`[SKETCH] submission-save failed: ${submissionResult.error.message}`);
        throw new ServiceUnavailableException('Hasil gambar belum tersimpan. Coba lagi.');
      }
      this.logger.warn('[SKETCH] zero-star submission skipped: stars_earned constraint not migrated yet');
    }

    // Unlock level berikutnya hanya kalau percobaan ini mendapat bintang.
    if (attemptStars > 0 && nextLevel) {
      const unlockResult = await db.from('user_sketch_challenge_progress').upsert({
        user_id: user.id,
        level_id: nextLevel.id,
        status: 'active',
        high_stars: 0,
        high_score: 0,
        attempts_count: 0,
        last_artwork_url: null,
        completed_at: null,
      }, { onConflict: 'user_id,level_id', ignoreDuplicates: true });
      if (unlockResult.error) {
        this.logger.warn(`sketch-challenge-unlock: ${unlockResult.error.message}`);
      }
    }

    // Misi dicatat dulu supaya EXP-nya ikut terhitung.
    if (attemptStars > 0) await this.incrementDailyMissionProgress(user.id, 'sketch_challenge');
    const rewards = await this.rewards(user.id);

    return {
      success: true,
      // Dipakai aplikasi untuk mengirim gambarnya; null bila tidak tersimpan.
      submission_id: submissionResult.data?.id ?? null,
      stars_earned: attemptStars,
      // Hanya kenaikan dari nilai terbaik sebelumnya.
      score_added: newHighScore - prevHighScore,
      best_stars: newHighStars,
      total_stars: rewards.stars,
      total_exp: rewards.exp,
      unlocked_level_id: nextLevel?.id ?? null,
      feedback_message: evaluation.feedback,
    };
  }

  /** Menyimpan gambar hasil anak sebagai cover di History. */
  async saveSketchArtwork(user: AuthUser, submissionId: string, file?: Express.Multer.File) {
    this.requireLearner(user);
    if (!file?.buffer?.length) throw new BadRequestException('File gambar wajib dikirim.');
    const db = this.supabase.getClient();
    const { data, error } = await db.from('sketch_challenge_submissions')
      .select('id').eq('id', submissionId).eq('user_id', user.id).maybeSingle();
    this.throwOnError(error, 'sketch-artwork-find');
    if (!data) throw new NotFoundException('Hasil gambar tidak ditemukan.');

    const path = await this.artworks.save(user.id, 'sketch-challenge', submissionId, file);
    if (!path) throw new ServiceUnavailableException('Gambar belum tersimpan. Coba lagi.');
    const updated = await db.from('sketch_challenge_submissions')
      .update({ artwork_image_url: path }).eq('id', submissionId).eq('user_id', user.id);
    this.throwOnError(updated.error, 'sketch-artwork-save');
    return { success: true };
  }

  async joinClassroom(user: AuthUser, input: JoinClassroomDto) {
    this.requireLearner(user);
    const db = this.supabase.getClient();
    const clean = input.code.replace(/^SKC-/i, '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();

    // 1. Cek sesi kode aktif di kelas
    const { data: session } = await db
      .from('learning_sessions')
      .select('id, classroom_id, school_id')
      .eq('status', 'active')
      .ilike('device_label', `JOIN_CODE:${clean}`)
      .order('started_at', { ascending: false })
      .limit(1)
      .maybeSingle();

    let matched: any = null;
    if (session?.classroom_id) {
      const { data: c } = await db
        .from('classrooms')
        .select('id, name, grade_label, school_id, schools(name)')
        .eq('id', session.classroom_id)
        .eq('is_active', true)
        .maybeSingle();
      matched = c;
    }

    // 2. Fallback: kecocokan nama + prefix id kelas atau preview code
    if (!matched) {
      const { data: classrooms, error } = await db
        .from('classrooms')
        .select('id, name, grade_label, school_id, schools(name)')
        .eq('is_active', true);

      this.throwOnError(error, 'classroom-join');

      matched = (classrooms ?? []).find((c) => {
        const namePart = (c.name ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase();
        const idPart = (c.id ?? '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase();
        const derived = `${namePart}${idPart}`;
        return derived === clean || (c.id && c.id.replace(/-/g, '').toUpperCase().startsWith(clean));
      }) ?? (clean === '8K2P' ? (classrooms ?? [])[0] : null);
    }

    if (!matched) {
      throw new NotFoundException({
        code: 'CLASSROOM_NOT_FOUND',
        message: 'Kode kelas tidak ditemukan. Periksa kode dari gurumu ya.',
      });
    }

    const studentId = await this.registerJoinedStudent(
      user,
      matched.school_id,
      matched.id,
      session?.id,
    );

    let teacherName = 'Guru Kelas';
    try {
      const { data: membership } = await db
        .from('school_memberships')
        .select('user_id')
        .eq('school_id', matched.school_id)
        .eq('is_active', true)
        .limit(1)
        .maybeSingle();

      if (membership?.user_id) {
        const adminUser = await this.supabase.getClient().auth.admin.getUserById(membership.user_id);
        const metaName = displayNameOf(adminUser.data?.user?.user_metadata);
        if (metaName) teacherName = metaName;
      }
    } catch {
      // Abaikan jika profil admin sekolah tidak dapat dimuat
    }

    const schoolObj = matched.schools as { name?: string } | null;

    return {
      student_id: studentId,
      classroom_id: matched.id,
      classroom_name: matched.name,
      school_name: schoolObj?.name ?? 'Sekolah Sketchoo',
      grade_label: matched.grade_label ?? '',
      teacher_name: teacherName,
    };
  }

  /**
   * Daftarkan atau perbarui profil siswa di tabel `students` (plus peserta sesi aktif)
   * agar muncul di daftar siswa guru saat bergabung lewat kode kelas.
   */
  private async registerJoinedStudent(
    user: AuthUser,
    schoolId: string,
    classroomId: string,
    sessionId?: string,
  ): Promise<string | null> {
    const db = this.supabase.getClient();
    const name = this.displayName(user).trim().slice(0, 80) || 'Siswa';
    const nowIso = new Date().toISOString();

    let hasUserIdColumn = true;
    let existing: { id: string } | null = null;

    const byUserId = await db
      .from('students')
      .select('id')
      .eq('school_id', schoolId)
      .eq('user_id', user.id)
      .limit(1)
      .maybeSingle();

    if (this.isMissingColumn(byUserId.error, 'user_id')) {
      hasUserIdColumn = false;
    } else {
      this.throwOnError(byUserId.error, 'classroom-join-student-lookup');
      existing = byUserId.data as { id: string } | null;
    }

    if (!existing) {
      const byCreator = await db
        .from('students')
        .select('id')
        .eq('school_id', schoolId)
        .eq('created_by_user_id', user.id)
        .limit(1)
        .maybeSingle();
      this.throwOnError(byCreator.error, 'classroom-join-student-creator-lookup');
      existing = byCreator.data as { id: string } | null;
    }

    let studentId: string | null = existing?.id ?? null;

    if (studentId) {
      const patch: Record<string, unknown> = {
        classroom_id: classroomId,
        name,
        is_active: true,
        updated_at: nowIso,
      };
      if (hasUserIdColumn) patch.user_id = user.id;

      const { error: updateError } = await db
        .from('students')
        .update(patch)
        .eq('id', studentId)
        .eq('school_id', schoolId);
      this.throwOnError(updateError, 'classroom-join-student-update');
    } else {
      const payload: Record<string, unknown> = {
        school_id: schoolId,
        classroom_id: classroomId,
        name,
        is_active: true,
        created_by_user_id: user.id,
      };
      if (hasUserIdColumn) payload.user_id = user.id;

      const { data: inserted, error: insertError } = await db
        .from('students')
        .insert(payload)
        .select('id')
        .single();

      if (insertError?.code === '23505') {
        const retryLookup = await db
          .from('students')
          .select('id')
          .eq('school_id', schoolId)
          .eq(hasUserIdColumn ? 'user_id' : 'created_by_user_id', user.id)
          .limit(1)
          .maybeSingle();
        this.throwOnError(retryLookup.error, 'classroom-join-student-retry');
        studentId = (retryLookup.data as { id: string } | null)?.id ?? null;
        if (studentId) {
          const { error: updateError } = await db
            .from('students')
            .update({ classroom_id: classroomId, name, is_active: true, updated_at: nowIso })
            .eq('id', studentId)
            .eq('school_id', schoolId);
          this.throwOnError(updateError, 'classroom-join-student-update');
        }
      } else {
        this.throwOnError(insertError, 'classroom-join-student-insert');
        studentId = (inserted as { id?: string } | null)?.id ?? null;
      }
    }

    if (sessionId && studentId) {
      const { error: partError } = await db
        .from('learning_session_participants')
        .upsert(
          { session_id: sessionId, student_id: studentId },
          { onConflict: 'session_id,student_id', ignoreDuplicates: true },
        );
      if (partError) {
        this.logger.warn(`[CLASSROOM] participant upsert skipped: ${partError.message}`);
      }
    }

    return studentId;
  }

  private isMissingColumn(error: { code?: string; message?: string } | null, column: string): boolean {
    if (!error) return false;
    return (
      error.code === '42703' ||
      error.code === 'PGRST204' ||
      (error.message ?? '').includes(column)
    );
  }

  /**
   * EXP: Sketch Challenge 10/15/20 untuk 1/2/3 bintang terbaik per level,
   * Jelajah Cilik 5 per stage yang pernah dijawab benar, dan hadiah tiap misi
   * selesai. Mengulang level tidak menambah EXP kecuali bintangnya naik.
   * Bintang: nilai gambar terbaik (1-3) dari setiap level Sketch Challenge.
   */
  private async rewards(userId: string): Promise<{ exp: number; stars: number }> {
    const db = this.supabase.getClient();
    const [explore, missions, levels] = await Promise.all([
      db.from('explore_attempts').select('question_id, points_awarded').eq('user_id', userId).gt('points_awarded', 0),
      db.from('user_mission_completions').select('mission:missions(reward_points)').eq('user_id', userId),
      db.from('user_sketch_challenge_progress').select('high_stars, high_score').eq('user_id', userId).gt('high_stars', 0),
    ]);
    for (const [source, result] of Object.entries({ explore, missions, levels })) {
      if (result.error) this.logger.warn(`[REWARDS] ${source}-read failed: ${result.error.message}`);
    }

    const sum = (rows: any[] | null, value: (row: any) => number | null | undefined) =>
      (rows ?? []).reduce<number>((total, row) => total + (value(row) ?? 0), 0);
    return {
      exp:
        sumBestScores<any>(explore.data, (row) => row.question_id, (row) => row.points_awarded) +
        sum(levels.data, (row) => row.high_score) +
        sum(missions.data, (row) => row.mission?.reward_points),
      stars: sum(levels.data, (row) => row.high_stars),
    };
  }

  async exploreStages(user: AuthUser) {
    this.requireLearner(user);
    const db = this.supabase.getClient();
    const { data, error } = await db
      .from('explore_attempts')
      .select('question_id, question:explore_questions(activity_type, prompt)')
      .eq('user_id', user.id)
      .eq('is_correct', true);
    this.throwOnError(error, 'explore-stages');

    const grouped = new Map<
      string,
      { question_id: string; activity_type: string; prompt: string; completed_count: number }
    >();

    for (const row of data ?? []) {
      const q = row.question as { activity_type?: string; prompt?: string } | null;
      const qid = row.question_id as string;
      const existing = grouped.get(qid);
      if (existing) {
        existing.completed_count += 1;
      } else {
        grouped.set(qid, {
          question_id: qid,
          activity_type: q?.activity_type ?? 'counting',
          prompt: q?.prompt ?? '',
          completed_count: 1,
        });
      }
    }

    return { items: Array.from(grouped.values()) };
  }

  async leaderboard(user: AuthUser) {
    this.requireLearner(user);
    const snapshot = await this.getLeaderboardSnapshot();
    const profileMap = new Map(snapshot.profileMap);
    if (!profileMap.has(user.id)) {
      profileMap.set(user.id, {
        name: this.displayName(user),
        avatar:
          typeof user.user_metadata?.avatar === 'string'
            ? user.user_metadata.avatar
            : null,
      });
    }

    const scoreEntries = snapshot.scores.some(([uid]) => uid === user.id)
      ? snapshot.scores
      : [...snapshot.scores, [user.id, 0] as [string, number]].sort(
          (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
        );

    const items = scoreEntries
      .filter(([uid]) => profileMap.has(uid))
      .slice(0, 50)
      .map(([uid, score], index) => {
        const profile = profileMap.get(uid)!;
        return {
          rank: index + 1,
          user_id: uid,
          name: profile.name,
          avatar: profile.avatar,
          score,
          is_current_user: uid === user.id,
        };
      });

    return { items };
  }

  private async getLeaderboardSnapshot() {
    const now = Date.now();
    if (this.leaderboardCache && this.leaderboardCache.expiresAt > now) {
      return this.leaderboardCache;
    }
    if (this.inFlightLeaderboard) {
      return this.inFlightLeaderboard;
    }

    this.inFlightLeaderboard = (async () => {
      const db = this.supabase.getClient();
      const [exploreRes, sketchRes, missionRes, usersRes] = await Promise.all([
        db.from('explore_attempts').select('user_id, question_id, points_awarded').gt('points_awarded', 0),
        db.from('user_sketch_challenge_progress').select('user_id, high_score').gt('high_score', 0),
        db.from('user_mission_completions').select('user_id, mission:missions(reward_points)'),
        db.auth.admin.listUsers({ page: 1, perPage: 200 }),
      ]);

      if (exploreRes.error) {
        this.logger.warn(`[LEADERBOARD] explore-read failed: ${exploreRes.error.message}`);
      }
      if (sketchRes.error) {
        this.logger.warn(`[LEADERBOARD] sketch-read failed: ${sketchRes.error.message}`);
      }

      const scoreMap = new Map<string, number>();
      const countedQuestions = new Set<string>();
      for (const row of exploreRes.data ?? []) {
        const uid = row.user_id as string | null;
        const question = `${uid}:${row.question_id}`;
        if (!uid || countedQuestions.has(question)) continue;
        countedQuestions.add(question);
        scoreMap.set(uid, (scoreMap.get(uid) ?? 0) + (row.points_awarded ?? 0));
      }
      for (const row of sketchRes.data ?? []) {
        const uid = row.user_id as string | null;
        if (!uid) continue;
        scoreMap.set(uid, (scoreMap.get(uid) ?? 0) + (row.high_score ?? 0));
      }

      if (missionRes.error) {
        this.logger.warn(`[LEADERBOARD] mission-read failed: ${missionRes.error.message}`);
      }
      for (const row of (missionRes.data ?? []) as any[]) {
        const uid = row.user_id as string;
        scoreMap.set(uid, (scoreMap.get(uid) ?? 0) + (row.mission?.reward_points ?? 0));
      }

      const profileMap = new Map<string, { name: string; avatar: string | null }>();
      for (const authUser of usersRes.data?.users ?? []) {
        const role = authUser.app_metadata?.role as string | undefined;
        if (role === 'admin' || role === 'superadmin') continue;
        const metaName = displayNameOf(authUser.user_metadata);
        const name =
          typeof metaName === 'string' && metaName.trim().length > 0
            ? metaName.trim()
            : authUser.email?.split('@')[0] ?? 'Pelajar';
        const avatar =
          typeof authUser.user_metadata?.avatar === 'string'
            ? authUser.user_metadata.avatar
            : null;
        profileMap.set(authUser.id, { name, avatar });
        if (!scoreMap.has(authUser.id)) {
          scoreMap.set(authUser.id, 0);
        }
      }

      const scores = Array.from(scoreMap.entries()).sort(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
      );

      const snapshot = {
        scores,
        profileMap,
        expiresAt: Date.now() + LEADERBOARD_CACHE_TTL_MS,
      };
      if (!exploreRes.error && !sketchRes.error && !missionRes.error && !usersRes.error) {
        this.leaderboardCache = snapshot;
      }
      return snapshot;
    })().finally(() => {
      this.inFlightLeaderboard = undefined;
    });

    return this.inFlightLeaderboard;
  }

  private async getActiveMissions(): Promise<any[]> {
    const now = Date.now();
    if (this.missionsCache && this.missionsCache.expiresAt > now) {
      return this.missionsCache.rows;
    }
    if (this.inFlightMissions) {
      return this.inFlightMissions;
    }

    this.inFlightMissions = (async () => {
      const { data, error } = await this.supabase
        .getClient()
        .from('missions')
        // '*' supaya tetap jalan sebelum kolom game_key dimigrasikan.
        .select('*')
        .eq('is_active', true)
        .order('sort_order', { ascending: true })
        .order('id', { ascending: true })
        .limit(200);
      this.throwOnError(error, 'mission-list');
      const rows = data ?? [];
      this.missionsCache = { rows, expiresAt: Date.now() + MISSIONS_CACHE_TTL_MS };
      return rows;
    })().finally(() => {
      this.inFlightMissions = undefined;
    });

    return this.inFlightMissions;
  }

  async incrementDailyMissionProgress(
    userId: string,
    activityType: 'sketch_challenge' | 'explore' | 'story',
    /** Game Explore yang dimainkan (explore_questions.activity_type). */
    gameKey?: string,
  ): Promise<void> {
    try {
      const db = this.supabase.getClient();
      const date = missionDate();
      const dayStart = missionDayStartIso(date);

      const missions = await this.getActiveMissions();
      if (!missions.length) return;

      const daily = selectDailyMissions(missions, date).filter(
        (m) =>
          m.activity_type === 'mixed' ||
          (m.activity_type === activityType && (!m.game_key || m.game_key === gameKey)),
      );
      if (!daily.length) return;

      // Satu baris per misi dipakai ulang; baris hari sebelumnya dimulai dari 0.
      const { data: progressRows, error: progressError } = await db
        .from('user_mission_progress')
        .select('id, mission_id, progress_count, status, updated_at')
        .eq('user_id', userId)
        .in(
          'mission_id',
          daily.map((m) => m.id),
        );
      if (progressError) throw new Error(progressError.message);

      const existingMap = new Map<string, { id: string; progress_count: number; status: string }>();
      for (const row of progressRows ?? []) {
        const isToday = new Date(row.updated_at as string) >= new Date(dayStart);
        existingMap.set(row.mission_id as string, {
          id: row.id as string,
          progress_count: isToday ? ((row.progress_count as number | null) ?? 0) : 0,
          status: isToday ? ((row.status as string | null) ?? 'not_started') : 'not_started',
        });
      }

      const nowIso = new Date().toISOString();
      for (const mission of daily) {
        const target = Math.max(1, (mission.target_count as number | null) ?? 1);
        const existing = existingMap.get(mission.id as string);
        if (existing?.status === 'completed') continue;

        const nextCount = Math.min(target, (existing?.progress_count ?? 0) + 1);
        const completed = nextCount >= target;
        const payload = {
          user_id: userId,
          mission_id: mission.id,
          progress_count: nextCount,
          status: completed ? 'completed' : 'in_progress',
          completed_at: completed ? nowIso : null,
          updated_at: nowIso,
        };

        const { error: saveError } = existing?.id
          ? await db.from('user_mission_progress').update(payload).eq('id', existing.id)
          : await db.from('user_mission_progress').insert(payload);
        if (saveError) {
          this.logger.warn(`[MISSION] progress save failed: ${saveError.message}`);
          continue;
        }

        if (completed) {
          // Catatan permanen untuk badge Master Misi.
          const { error: logError } = await db.from('user_mission_completions').upsert(
            { user_id: userId, mission_id: mission.id, completed_on: date },
            { onConflict: 'user_id,mission_id,completed_on', ignoreDuplicates: true },
          );
          if (logError) {
            this.logger.warn(`[MISSION] completion log failed: ${logError.message}`);
          }
        }
      }
    } catch (err) {
      this.logger.warn(`[MISSION] auto-progress update skipped: ${err}`);
    }
  }

  private requireLearner(user: AuthUser) {
    const role = user.app_metadata?.role;
    if (role === 'admin' || role === 'superadmin') {
      throw new ForbiddenException('Endpoint ini khusus untuk akun pembelajar.');
    }
  }

  private throwOnError(error: { code?: string; status?: number } | null, operation: string) {
    if (!error) return;
    this.logger.warn(`Supabase learning operation failed (${operation}; status=${error.status ?? 'unknown'}; code=${error.code ?? 'unknown'})`);
    throw new ServiceUnavailableException('Data belajar sedang tidak tersedia.');
  }
}
