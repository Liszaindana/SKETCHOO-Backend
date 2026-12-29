import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class LearnerListQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 25;
}

export class CursorPageQueryDto extends LearnerListQueryDto {
  @IsOptional()
  @IsUUID()
  cursor?: string;
}

export class HistoryQueryDto extends LearnerListQueryDto {
  @IsOptional()
  @IsIn(['sketch', 'sketch_challenge', 'explore', 'story'])
  type?: 'sketch' | 'sketch_challenge' | 'explore' | 'story';

  // History uses an opaque timestamp + UUID cursor across multiple tables.
  @IsOptional()
  @IsString()
  @MaxLength(512)
  cursor?: string;
}

export class MissionListQueryDto extends CursorPageQueryDto {
  @IsOptional()
  @IsIn(['not_started', 'in_progress', 'completed'])
  status?: 'not_started' | 'in_progress' | 'completed';
}

export class SketchTemplateQueryDto extends CursorPageQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(80)
  category?: string;

  @IsOptional()
  @IsIn(['easy', 'medium', 'hard'])
  difficulty?: 'easy' | 'medium' | 'hard';
}

export class ExploreQuestionQueryDto extends CursorPageQueryDto {
  @IsIn(['object_recognition', 'body_parts', 'counting', 'puzzle'])
  activity_type!: 'object_recognition' | 'body_parts' | 'counting' | 'puzzle';

  @IsOptional()
  @IsIn(['easy', 'medium', 'hard'])
  difficulty?: 'easy' | 'medium' | 'hard';
}

export class SubmitExploreAttemptDto {
  @IsUUID()
  question_id!: string;

  @IsString()
  @MaxLength(128)
  answer!: string;
}

export class CompleteSketchChallengeDto {
  @IsString()
  @MaxLength(80)
  level_id!: string;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  stroke_count!: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  total_points!: number;

  @Type(() => Number)
  @IsInt()
  @Min(0)
  duration_seconds!: number;

  /**
   * Normalized drawing polylines: [[[x, y], ...], ...].
   * Values are relative to the guide width (0–1), so y may reach ~1.0833.
   * Nested points are sanitized by the evaluator.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(80)
  strokes?: unknown;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  artwork_image_url?: string;
}

export class JoinClassroomDto {
  @IsString()
  @MinLength(4)
  @MaxLength(32)
  code!: string;
}
