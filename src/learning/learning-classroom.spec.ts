import { ArtworkStorageService } from '../common/supabase/artwork-storage.service.js';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AuthUser } from '../auth/auth.types.js';
import type { SupabaseAdminService } from '../common/supabase/supabase-admin.service.js';
import { AdminFoundationService } from '../schools/admin-foundation.service.js';
import { SchoolAccessService } from '../schools/school-access.service.js';
import { BadgeService } from './badge.service.js';
import { LearningService } from './learning.service.js';

type Row = Record<string, any>;

class FakeClassroomDb {
  tables: Record<string, Row[]> = {
    schools: [],
    classrooms: [],
    learning_sessions: [],
    learning_session_participants: [],
    school_memberships: [],
    students: [],
    activities: [],
    explore_attempts: [],
    sketch_challenge_submissions: [],
    stories: [],
  };
  missingStudentUserIdColumn = false;

  from(name: string) {
    const rows = (this.tables[name] ??= []);
    const filters: Array<(row: Row) => boolean> = [];
    let limit = Infinity;
    let singleMode: 'none' | 'single' | 'maybeSingle' = 'none';
    let selectedCols = '*';
    let mode: 'select' | 'insert' | 'update' | 'upsert' = 'select';
    let payload: any = null;
    let onConflict = '';

    const checkMissingUserId = () =>
      name === 'students' &&
      this.missingStudentUserIdColumn &&
      (selectedCols.includes('user_id') ||
        filters.some((f: any) => f._col === 'user_id') ||
        (payload && 'user_id' in payload));

    const matchRows = () => rows.filter((r) => filters.every((f) => f(r)));

    const execute = () => {
      if (checkMissingUserId()) {
        return {
          data: null,
          error: { code: '42703', message: 'column students.user_id does not exist' },
        };
      }

      if (mode === 'insert') {
        const item = { id: `${name}-${rows.length + 1}`, ...payload };
        rows.push(item);
        return {
          data: singleMode === 'none' ? [item] : item,
          error: null,
        };
      }

      if (mode === 'update') {
        const matched = matchRows().map((r) => Object.assign(r, payload));
        return {
          data: singleMode === 'none' ? matched : (matched[0] ?? null),
          error: null,
        };
      }

      if (mode === 'upsert') {
        const items = [payload].flat();
        const conflictCols = onConflict.split(',').map((c) => c.trim()).filter(Boolean);
        for (const item of items) {
          const dup =
            conflictCols.length > 0 &&
            rows.some((r) => conflictCols.every((c) => r[c] === item[c]));
          if (!dup) rows.push({ id: `${name}-${rows.length + 1}`, ...item });
        }
        return { data: [], error: null };
      }

      const result = matchRows().slice(0, limit);
      if (singleMode === 'single') return { data: result[0] ?? null, error: null };
      if (singleMode === 'maybeSingle') return { data: result[0] ?? null, error: null };
      return { data: result, error: null };
    };

    const query: any = {
      select: (cols = '*') => {
        selectedCols = cols;
        return query;
      },
      order: () => query,
      eq: (k: string, v: unknown) => {
        const fn: any = (r: Row) => r[k] === v;
        fn._col = k;
        filters.push(fn);
        return query;
      },
      ilike: (k: string, pattern: string) => {
        const target = pattern.replace(/%/g, '').toLowerCase();
        filters.push((r) => String(r[k] ?? '').toLowerCase() === target);
        return query;
      },
      limit: (n: number) => {
        limit = n;
        return query;
      },
      single: () => {
        singleMode = 'single';
        return query;
      },
      maybeSingle: () => {
        singleMode = 'maybeSingle';
        return query;
      },
      insert: (row: Row) => {
        mode = 'insert';
        payload = row;
        return query;
      },
      update: (patch: Row) => {
        mode = 'update';
        payload = patch;
        return query;
      },
      upsert: (row: Row | Row[], opts?: { onConflict?: string }) => {
        mode = 'upsert';
        payload = row;
        onConflict = opts?.onConflict ?? '';
        return query;
      },
      // oxlint-disable-next-line unicorn/no-thenable -- query Supabase memang thenable
      then: (done: any, fail: any) => Promise.resolve(execute()).then(done, fail),
    };
    return query;
  }

  auth = {
    admin: {
      getUserById: async () => ({
        data: { user: { user_metadata: { name: 'Bu Asri' } } },
      }),
    },
  };
}

describe('Classroom join & teacher student list integration', () => {
  let db: FakeClassroomDb;
  let learning: LearningService;
  let adminFoundation: AdminFoundationService;

  const learner: AuthUser = {
    id: 'learner-1',
    email: 'budi@sketchoo.id',
    user_metadata: { name: 'Budi Santoso' },
    app_metadata: {},
  };

  const teacher: AuthUser = {
    id: 'teacher-1',
    email: 'guru@sketchoo.id',
    user_metadata: { name: 'Bu Asri' },
    app_metadata: { role: 'admin' },
  };

  beforeEach(() => {
    db = new FakeClassroomDb();
    const supabase = { getClient: () => db } as unknown as SupabaseAdminService;
    learning = new LearningService(supabase, new BadgeService(supabase), new ArtworkStorageService(supabase));
    const access = new SchoolAccessService(supabase);
    adminFoundation = new AdminFoundationService(access);

    db.tables.schools.push({
      id: 'school-1',
      name: 'SDN 1',
      is_active: true,
    });
    db.tables.school_memberships.push({
      id: 'mem-1',
      school_id: 'school-1',
      user_id: teacher.id,
      membership_role: 'teacher',
      is_active: true,
    });
    db.tables.classrooms.push(
      {
        id: 'class-1',
        school_id: 'school-1',
        name: 'Kelas 1A',
        grade_label: '1A',
        is_active: true,
        schools: { name: 'SDN 1' },
      },
      {
        id: 'class-2',
        school_id: 'school-1',
        name: 'Kelas 1B',
        grade_label: '1B',
        is_active: true,
        schools: { name: 'SDN 1' },
      },
    );
    db.tables.learning_sessions.push(
      {
        id: 'sess-1',
        school_id: 'school-1',
        classroom_id: 'class-1',
        status: 'active',
        device_label: 'JOIN_CODE:ABC123',
        started_at: '2026-12-30T01:00:00Z',
      },
      {
        id: 'sess-2',
        school_id: 'school-1',
        classroom_id: 'class-2',
        status: 'active',
        device_label: 'JOIN_CODE:XYZ789',
        started_at: '2026-12-30T01:05:00Z',
      },
    );
  });

  it('registers student in students table & teacher list on join, without duplicating on re-join', async () => {
    const res = await learning.joinClassroom(learner, { code: 'SKC-ABC123' });
    expect(res).toMatchObject({
      classroom_id: 'class-1',
      classroom_name: 'Kelas 1A',
      teacher_name: 'Bu Asri',
    });

    const list1 = await adminFoundation.listStudents(teacher, {});
    expect(list1.items).toHaveLength(1);
    expect(list1.items[0]).toMatchObject({
      name: 'Budi Santoso',
      classroom_id: 'class-1',
      school_id: 'school-1',
    });
    expect(db.tables.learning_session_participants).toHaveLength(1);

    // Pindah kelas pakai kode lain: tetap 1 row siswa di sekolah yang sama, classroom_id terupdate.
    await learning.joinClassroom(learner, { code: 'XYZ789' });
    const list2 = await adminFoundation.listStudents(teacher, {});
    expect(list2.items).toHaveLength(1);
    expect(list2.items[0]).toMatchObject({
      name: 'Budi Santoso',
      classroom_id: 'class-2',
    });
  });

  it('still works before user_id column migration is applied', async () => {
    db.missingStudentUserIdColumn = true;
    await learning.joinClassroom(learner, { code: 'ABC123' });
    await learning.joinClassroom(learner, { code: 'XYZ789' });

    const list = await adminFoundation.listStudents(teacher, {});
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({
      name: 'Budi Santoso',
      classroom_id: 'class-2',
    });
  });

  it('exposes linked mobile learner progress to teacher studentProgress', async () => {
    const joined = await learning.joinClassroom(learner, { code: 'ABC123' });
    db.tables.explore_attempts.push({
      id: 'att-1',
      user_id: learner.id,
      points_awarded: 5,
      created_at: '2026-12-30T02:00:00Z',
    });
    db.tables.sketch_challenge_submissions.push({
      id: 'sk-1',
      user_id: learner.id,
      stars_earned: 3,
      score_awarded: 20,
      created_at: '2026-12-30T03:00:00Z',
    });

    const progress = await adminFoundation.studentProgress(teacher, joined.student_id!);
    expect(progress).toMatchObject({
      completed_activities: 2,
      submitted_sketches: 1,
      total_points: 25,
      last_activity_at: '2026-12-30T03:00:00Z',
    });
  });
});
