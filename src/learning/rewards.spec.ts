import { describe, expect, it, vi } from 'vitest';
import { LearningService } from './learning.service.js';

const evaluateSketchMock = vi.hoisted(() => vi.fn());
vi.mock('./sketch-evaluator.js', async (original) => ({
  ...(await original<object>()),
  evaluateSketch: evaluateSketchMock,
}));

function serviceWith(tables: Record<string, unknown[]>) {
  const client = {
    from: (table: string) => {
      const query: any = {
        select: () => query,
        eq: () => query,
        gt: () => query,
        // oxlint-disable-next-line unicorn/no-thenable -- meniru query supabase-js
        then: (resolve: (value: unknown) => void) => resolve({ data: tables[table] ?? [], error: null }),
      };
      return query;
    },
    auth: {
      admin: {
        listUsers: async () => ({ data: { users: [{ id: 'u1', user_metadata: { name: 'Arka' } }] }, error: null }),
      },
    },
  };
  const service = Object.create(LearningService.prototype);
  service.supabase = { getClient: () => client };
  service.logger = { warn: () => {} };
  return service;
}

describe('EXP dan bintang', () => {
  const service = serviceWith({
    explore_attempts: [
      { user_id: 'u1', question_id: 'a', points_awarded: 5 },
      { user_id: 'u1', question_id: 'a', points_awarded: 5 },
      { user_id: 'u1', question_id: 'b', points_awarded: 5 },
    ],
    user_mission_completions: [{ user_id: 'u1', mission: { reward_points: 30 } }],
    user_sketch_challenge_progress: [
      { user_id: 'u1', high_stars: 3, high_score: 20 },
      { user_id: 'u1', high_stars: 1, high_score: 10 },
    ],
  });

  it('tiap level dan stage dihitung sekali dengan nilai terbaiknya', async () => {
    expect(await service.rewards('u1')).toEqual({ exp: 70, stars: 4 });
  });

  it('peringkat memakai EXP yang sama dengan profil', async () => {
    expect((await service.getLeaderboardSnapshot()).scores).toEqual([['u1', 70]]);
  });
});

describe('mengulang level Sketch Challenge', () => {
  it.each([
    { sebelumnya: 0, hasil: 3, tambahan: 20 },
    { sebelumnya: 2, hasil: 3, tambahan: 5 },
    { sebelumnya: 3, hasil: 3, tambahan: 0 },
    { sebelumnya: 3, hasil: 1, tambahan: 0 },
  ])('dari $sebelumnya ke $hasil bintang menambah $tambahan EXP', async ({ sebelumnya, hasil, tambahan }) => {
    const score = [0, 10, 15, 20];
    evaluateSketchMock.mockReturnValue({ stars: hasil, score: score[hasil], feedback: '' });
    const saved: any[] = [];
    const table: any = {
      select: () => table,
      eq: () => table,
      insert: () => table,
      upsert: async (row: any) => {
        saved.push(row);
        return { error: null };
      },
      maybeSingle: async () => ({
        data: { id: 's', status: 'completed', high_stars: sebelumnya, high_score: score[sebelumnya] },
        error: null,
      }),
    };
    const service = Object.create(LearningService.prototype);
    service.supabase = { getClient: () => ({ from: () => table }) };
    service.logger = { warn: () => {}, error: () => {} };
    service.requireLearner = () => {};
    service.incrementDailyMissionProgress = async () => {};
    service.rewards = async () => ({ exp: 0, stars: 0 });

    const result = await service.completeSketchChallenge({ id: 'u1' }, { level_id: 'bebek', strokes: [] });
    expect(result.score_added).toBe(tambahan);
    expect(saved[0].high_stars).toBe(Math.max(sebelumnya, hasil));
  });
});
