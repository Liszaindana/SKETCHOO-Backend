import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { ExploreQuestionQueryDto } from './learner-query.dto.js';

const errorsFor = (activity_type: string) =>
  validateSync(plainToInstance(ExploreQuestionQueryDto, { activity_type }));

describe('ExploreQuestionQueryDto', () => {
  it('menerima aktivitas puzzle', () => {
    expect(errorsFor('puzzle')).toHaveLength(0);
  });

  it('menolak aktivitas yang tidak dikenal', () => {
    expect(errorsFor('balapan')).not.toHaveLength(0);
  });
});
