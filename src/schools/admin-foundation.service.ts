import { sumBestScores } from '../common/best-scores.js';
import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { AuthUser } from '../auth/auth.types.js';
import { SchoolAccessService } from './school-access.service.js';
import type { ListQueryDto } from './dto/list-query.dto.js';
import type { CreateStudentDto } from './dto/create-student.dto.js';
import type { UpdateStudentDto } from './dto/update-student.dto.js';
import type { CreateSessionDto } from './dto/create-session.dto.js';
import type { AddSessionParticipantDto } from './dto/add-session-participant.dto.js';

@Injectable()
export class AdminFoundationService {
  private readonly logger = new Logger(AdminFoundationService.name);

  constructor(private readonly access: SchoolAccessService) {}

  async dashboard(user: AuthUser) {
    const scope = await this.access.requireAdmin(user);
    const db = this.access.getClient();
    const [students, classrooms, sessions] = await Promise.all([
      db.from('students').select('id', { count: 'exact', head: true }).eq('school_id', scope.school_id).eq('is_active', true),
      db.from('classrooms').select('id', { count: 'exact', head: true }).eq('school_id', scope.school_id).eq('is_active', true),
      db.from('learning_sessions').select('id, classroom_id, status, started_at, ended_at, device_label')
        .eq('school_id', scope.school_id).order('started_at', { ascending: false }).limit(5),
    ]);
    this.throwOnError(students.error, 'admin-dashboard-students');
    this.throwOnError(classrooms.error, 'admin-dashboard-classrooms');
    this.throwOnError(sessions.error, 'admin-dashboard-sessions');
    return {
      school_id: scope.school_id,
      active_students: students.count ?? 0,
      active_classrooms: classrooms.count ?? 0,
      recent_sessions: sessions.data ?? [],
    };
  }

  async listStudents(user: AuthUser, query: ListQueryDto & { classroom_id?: string }) {
    const scope = await this.access.requireAdmin(user);
    const db = this.access.getClient();
    let request = db.from('students')
      .select('id, school_id, classroom_id, name, is_active, created_at, updated_at')
      .eq('school_id', scope.school_id)
      .order('id', { ascending: true })
      .limit((query.limit ?? 25) + 1);
    if (query.classroom_id) request = request.eq('classroom_id', query.classroom_id);
    if (query.q?.trim()) request = request.ilike('name', `%${query.q.trim()}%`);
    if (query.cursor) request = request.gt('id', query.cursor);
    const { data, error } = await request;
    this.throwOnError(error, 'student-list');
    const rows = data ?? [];
    const hasMore = rows.length > (query.limit ?? 25);
    const items = hasMore ? rows.slice(0, query.limit ?? 25) : rows;
    return { items, next_cursor: hasMore ? items.at(-1)?.id ?? null : null };
  }

  async createStudent(user: AuthUser, input: CreateStudentDto) {
    const scope = await this.access.requireAdmin(user);
    await this.requireClassroom(scope.school_id, input.classroom_id);
    const { data, error } = await this.access.getClient().from('students').insert({
      school_id: scope.school_id,
      classroom_id: input.classroom_id,
      name: input.name.trim(),
      created_by_user_id: user.id,
    }).select('id, school_id, classroom_id, name, is_active, created_at, updated_at').single();
    this.throwOnError(error, 'student-create');
    if (!data) throw new ServiceUnavailableException('Profil siswa tidak berhasil dibuat.');
    await this.access.audit(user.id, 'student.created', 'student', data.id, { school_id: scope.school_id, classroom_id: input.classroom_id });
    return data;
  }

  async getStudent(user: AuthUser, studentId: string) {
    const scope = await this.access.requireAdmin(user);
    return this.requireStudent(scope.school_id, studentId);
  }

  async updateStudent(user: AuthUser, studentId: string, input: UpdateStudentDto) {
    const scope = await this.access.requireAdmin(user);
    const changes: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (input.name !== undefined) changes.name = input.name.trim();
    if (input.is_active !== undefined) changes.is_active = input.is_active;
    if (input.classroom_id !== undefined) {
      await this.requireClassroom(scope.school_id, input.classroom_id);
      changes.classroom_id = input.classroom_id;
    }
    const { data, error } = await this.access.getClient().from('students').update(changes)
      .eq('id', studentId).eq('school_id', scope.school_id)
      .select('id, school_id, classroom_id, name, is_active, created_at, updated_at').maybeSingle();
    this.throwOnError(error, 'student-update');
    if (!data) throw new NotFoundException('Siswa tidak ditemukan atau tidak dapat diakses.');
    await this.access.audit(user.id, 'student.updated', 'student', studentId, {
      school_id: scope.school_id,
      changed_fields: Object.keys(input),
    });
    return data;
  }

  async studentProgress(user: AuthUser, studentId: string) {
    const scope = await this.access.requireAdmin(user);
    await this.requireStudent(scope.school_id, studentId);
    const db = this.access.getClient();
    const [{ data, error }, linkedUserId] = await Promise.all([
      db.from('activities')
        .select('activity_type, points_awarded, created_at')
        .eq('student_id', studentId)
        .order('created_at', { ascending: false }),
      this.resolveLinkedUserId(scope.school_id, studentId),
    ]);
    this.throwOnError(error, 'student-progress');
    const records = data ?? [];

    let completedActivities = records.length;
    let submittedSketches = records.filter((item) => item.activity_type === 'sketch_challenge').length;
    let generatedStories = records.filter((item) => item.activity_type === 'story').length;
    let totalPoints = records.reduce((sum, item) => sum + (item.points_awarded ?? 0), 0);
    let lastActivityAt: string | null = records[0]?.created_at ?? null;

    if (linkedUserId) {
      const [exploreRes, sketchRes, storyRes] = await Promise.all([
        db.from('explore_attempts')
          .select('question_id, points_awarded, created_at')
          .eq('user_id', linkedUserId)
          .order('created_at', { ascending: false }),
        db.from('sketch_challenge_submissions')
          .select('level_id, score_awarded, stars_earned, created_at')
          .eq('user_id', linkedUserId)
          .order('created_at', { ascending: false }),
        db.from('stories')
          .select('created_at')
          .eq('user_id', linkedUserId)
          .eq('status', 'completed')
          .order('created_at', { ascending: false }),
      ]);
      const exploreRows = exploreRes.data ?? [];
      const sketchRows = sketchRes.data ?? [];
      const storyRows = storyRes.data ?? [];

      completedActivities += exploreRows.length + sketchRows.length + storyRows.length;
      submittedSketches += sketchRows.filter((row) => (row.stars_earned ?? 0) > 0).length;
      generatedStories += storyRows.length;
      totalPoints +=
        sumBestScores<any>(exploreRows, (row) => row.question_id, (row) => row.points_awarded) +
        sumBestScores<any>(sketchRows, (row) => row.level_id, (row) => row.score_awarded);

      const candidates = [
        lastActivityAt,
        exploreRows[0]?.created_at ?? null,
        sketchRows[0]?.created_at ?? null,
        storyRows[0]?.created_at ?? null,
      ].filter((ts): ts is string => Boolean(ts));
      if (candidates.length) {
        candidates.sort((a, b) => b.localeCompare(a));
        lastActivityAt = candidates[0] ?? null;
      }
    }

    return {
      student_id: studentId,
      completed_activities: completedActivities,
      submitted_sketches: submittedSketches,
      generated_stories: generatedStories,
      total_points: totalPoints,
      last_activity_at: lastActivityAt,
    };
  }

  async studentHistory(user: AuthUser, studentId: string, query: ListQueryDto) {
    const scope = await this.access.requireAdmin(user);
    await this.requireStudent(scope.school_id, studentId);
    const db = this.access.getClient();
    const limit = query.limit ?? 25;
    let request = db.from('activities')
      .select('id, activity_type, title, score, points_awarded, result_summary, created_at')
      .eq('student_id', studentId).order('id', { ascending: true })
      .limit(limit + 1);
    if (query.cursor) request = request.gt('id', query.cursor);

    const [{ data, error }, linkedUserId] = await Promise.all([
      request,
      query.cursor ? Promise.resolve(null) : this.resolveLinkedUserId(scope.school_id, studentId),
    ]);
    this.throwOnError(error, 'student-history');
    const rows = data ?? [];

    if (!linkedUserId) {
      const hasMore = rows.length > limit;
      const items = hasMore ? rows.slice(0, limit) : rows;
      return { items, next_cursor: hasMore ? items.at(-1)?.id ?? null : null };
    }

    const [exploreRes, sketchRes, storyRes] = await Promise.all([
      db.from('explore_attempts')
        .select('id, is_correct, points_awarded, created_at, question:explore_questions(prompt)')
        .eq('user_id', linkedUserId)
        .order('created_at', { ascending: false })
        .limit(limit),
      db.from('sketch_challenge_submissions')
        .select('id, level_id, stars_earned, score_awarded, feedback_message, created_at')
        .eq('user_id', linkedUserId)
        .order('created_at', { ascending: false })
        .limit(limit),
      db.from('stories')
        .select('id, title, detected_object, created_at')
        .eq('user_id', linkedUserId)
        .eq('status', 'completed')
        .order('created_at', { ascending: false })
        .limit(limit),
    ]);

    const combined = [
      ...rows,
      ...(exploreRes.data ?? []).map((row: any) => ({
        id: row.id,
        activity_type: 'explore',
        title: (row.question as { prompt?: string } | null)?.prompt ?? 'Jelajah Cilik',
        score: row.is_correct ? 100 : 0,
        points_awarded: row.points_awarded ?? 0,
        result_summary: row.is_correct ? 'Jawaban benar' : 'Jawaban belum tepat',
        created_at: row.created_at,
      })),
      ...(sketchRes.data ?? []).map((row: any) => ({
        id: row.id,
        activity_type: 'sketch_challenge',
        title: `Sketch Challenge: ${row.level_id}`,
        score: row.score_awarded ?? 0,
        points_awarded: row.score_awarded ?? 0,
        result_summary: row.feedback_message ?? `${row.stars_earned ?? 0} bintang`,
        created_at: row.created_at,
      })),
      ...(storyRes.data ?? []).map((row: any) => ({
        id: row.id,
        activity_type: 'story',
        title: row.title ?? row.detected_object ?? 'Cerita SKETCHOO',
        score: null,
        points_awarded: 0,
        result_summary: 'Cerita berhasil dibuat',
        created_at: row.created_at,
      })),
    ]
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
      .slice(0, limit);

    return { items: combined, next_cursor: null };
  }

  async createSession(user: AuthUser, input: CreateSessionDto) {
    const scope = await this.access.requireAdmin(user);
    if (input.classroom_id) await this.requireClassroom(scope.school_id, input.classroom_id);
    const { data, error } = await this.access.getClient().from('learning_sessions').insert({
      school_id: scope.school_id,
      classroom_id: input.classroom_id ?? null,
      device_label: input.device_label?.trim() || null,
      created_by_user_id: user.id,
    }).select('id, classroom_id, status, started_at, ended_at, device_label').single();
    if (error?.code === '23505') throw new ConflictException('Sudah ada sesi aktif untuk kelas ini.');
    this.throwOnError(error, 'session-create');
    if (!data) throw new ServiceUnavailableException('Sesi belajar tidak berhasil dibuat.');
    await this.access.audit(user.id, 'session.started', 'learning_session', data.id, { school_id: scope.school_id, classroom_id: input.classroom_id ?? null });
    return data;
  }

  async listSessions(user: AuthUser, query: ListQueryDto) {
    const scope = await this.access.requireAdmin(user);
    let request = this.access.getClient().from('learning_sessions')
      .select('id, classroom_id, status, started_at, ended_at, device_label')
      .eq('school_id', scope.school_id).order('id', { ascending: true })
      .limit((query.limit ?? 25) + 1);
    if (query.cursor) request = request.gt('id', query.cursor);
    const { data, error } = await request;
    this.throwOnError(error, 'session-list');
    const rows = data ?? [];
    const hasMore = rows.length > (query.limit ?? 25);
    const items = hasMore ? rows.slice(0, query.limit ?? 25) : rows;
    return { items, next_cursor: hasMore ? items.at(-1)?.id ?? null : null };
  }

  async getSession(user: AuthUser, sessionId: string) {
    const scope = await this.access.requireAdmin(user);
    const session = await this.requireSession(scope.school_id, sessionId);
    const { data, error } = await this.access.getClient().from('learning_session_participants')
      .select('id, student_id, joined_at, left_at').eq('session_id', sessionId);
    this.throwOnError(error, 'session-participants');
    const participants = data ?? [];
    if (!participants.length) return { ...session, participants: [] };
    const ids = participants.map((participant) => participant.student_id);
    const { data: students, error: studentError } = await this.access.getClient().from('students')
      .select('id, name, classroom_id, is_active').in('id', ids).eq('school_id', scope.school_id);
    this.throwOnError(studentError, 'session-students');
    const byId = new Map((students ?? []).map((student) => [student.id, student]));
    return { ...session, participants: participants.map((participant) => ({ ...participant, student: byId.get(participant.student_id) ?? null })) };
  }

  async addSessionParticipant(user: AuthUser, sessionId: string, input: AddSessionParticipantDto) {
    const scope = await this.access.requireAdmin(user);
    const session = await this.requireSession(scope.school_id, sessionId);
    if (session.status !== 'active') throw new ConflictException('Sesi ini sudah selesai.');
    const student = await this.requireStudent(scope.school_id, input.student_id);
    if (session.classroom_id && session.classroom_id !== student.classroom_id) {
      throw new ForbiddenException('Siswa tidak berasal dari kelas pada sesi ini.');
    }
    const { data, error } = await this.access.getClient().from('learning_session_participants')
      .insert({ session_id: sessionId, student_id: input.student_id })
      .select('id, session_id, student_id, joined_at').single();
    if (error?.code === '23505') throw new ConflictException('Siswa sudah tercatat di sesi ini.');
    this.throwOnError(error, 'session-participant-add');
    await this.access.audit(user.id, 'session.participant_added', 'learning_session', sessionId, { student_id: input.student_id, school_id: scope.school_id });
    return data;
  }

  async completeSession(user: AuthUser, sessionId: string) {
    const scope = await this.access.requireAdmin(user);
    const { data, error } = await this.access.getClient().from('learning_sessions')
      .update({ status: 'completed', ended_at: new Date().toISOString() })
      .eq('id', sessionId).eq('school_id', scope.school_id).eq('status', 'active')
      .select('id, classroom_id, status, started_at, ended_at, device_label').maybeSingle();
    this.throwOnError(error, 'session-complete');
    if (!data) throw new NotFoundException('Sesi aktif tidak ditemukan.');
    await this.access.audit(user.id, 'session.completed', 'learning_session', sessionId, { school_id: scope.school_id });
    return data;
  }

  private async requireClassroom(schoolId: string, classroomId: string) {
    const { data, error } = await this.access.getClient().from('classrooms')
      .select('id, is_active').eq('id', classroomId).eq('school_id', schoolId).maybeSingle();
    this.throwOnError(error, 'classroom-scope-check');
    if (!data) throw new NotFoundException('Kelas tidak ditemukan atau tidak dapat diakses.');
    if (!data.is_active) throw new ConflictException('Kelas sedang dinonaktifkan.');
    return data;
  }

  private async requireStudent(schoolId: string, studentId: string) {
    const { data, error } = await this.access.getClient().from('students')
      .select('id, school_id, classroom_id, name, is_active, created_at, updated_at')
      .eq('id', studentId).eq('school_id', schoolId).maybeSingle();
    this.throwOnError(error, 'student-scope-check');
    if (!data) throw new NotFoundException('Siswa tidak ditemukan atau tidak dapat diakses.');
    return data;
  }

  private async requireSession(schoolId: string, sessionId: string) {
    const { data, error } = await this.access.getClient().from('learning_sessions')
      .select('id, school_id, classroom_id, status, started_at, ended_at, device_label')
      .eq('id', sessionId).eq('school_id', schoolId).maybeSingle();
    this.throwOnError(error, 'session-scope-check');
    if (!data) throw new NotFoundException('Sesi tidak ditemukan atau tidak dapat diakses.');
    return data;
  }

  private async resolveLinkedUserId(schoolId: string, studentId: string): Promise<string | null> {
    const db = this.access.getClient();
    const withUser = await db
      .from('students')
      .select('user_id, created_by_user_id')
      .eq('id', studentId)
      .eq('school_id', schoolId)
      .maybeSingle();

    let userId: string | null = null;
    let createdByUserId: string | null = null;

    if (
      withUser.error &&
      (withUser.error.code === '42703' ||
        withUser.error.code === 'PGRST204' ||
        (withUser.error.message ?? '').includes('user_id'))
    ) {
      const fallback = await db
        .from('students')
        .select('created_by_user_id')
        .eq('id', studentId)
        .eq('school_id', schoolId)
        .maybeSingle();
      createdByUserId = (fallback.data as { created_by_user_id?: string | null } | null)?.created_by_user_id ?? null;
    } else if (!withUser.error && withUser.data) {
      const row = withUser.data as { user_id?: string | null; created_by_user_id?: string | null };
      userId = row.user_id ?? null;
      createdByUserId = row.created_by_user_id ?? null;
    }

    if (userId) return userId;
    if (!createdByUserId) return null;

    // Jika pembuat record bukan admin sekolah di school_memberships, berarti siswa join sendiri.
    const { data: membership } = await db
      .from('school_memberships')
      .select('id')
      .eq('school_id', schoolId)
      .eq('user_id', createdByUserId)
      .limit(1)
      .maybeSingle();
    return membership ? null : createdByUserId;
  }

  private throwOnError(error: { code?: string; status?: number } | null, operation: string) {
    if (!error) return;
    this.logger.warn(`Supabase operation failed (${operation}; status=${error.status ?? 'unknown'}; code=${error.code ?? 'unknown'})`);
    throw new ServiceUnavailableException('Data sekolah sedang tidak tersedia.');
  }
}
