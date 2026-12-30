import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { CurrentUser } from '../auth/current-user.decorator.js';
import { SupabaseAuthGuard } from '../auth/auth.guard.js';
import type { AuthUser } from '../auth/auth.types.js';
import {
  CompleteSketchChallengeDto,
  CursorPageQueryDto,
  ExploreQuestionQueryDto,
  HistoryQueryDto,
  JoinClassroomDto,
  MissionListQueryDto,
  SketchTemplateQueryDto,
  SubmitExploreAttemptDto,
} from './dto/learner-query.dto.js';
import { HISTORY_TABLES, LearningService, type HistoryType } from './learning.service.js';

const HISTORY_TYPES = Object.fromEntries(
  Object.keys(HISTORY_TABLES).map((type) => [type, type]),
) as Record<HistoryType, HistoryType>;

@Controller()
@UseGuards(SupabaseAuthGuard)
export class LearningController {
  constructor(private readonly learning: LearningService) {}

  @Get('dashboard')
  dashboard(@CurrentUser() user: AuthUser) {
    return this.learning.dashboard(user);
  }

  @Get('missions')
  missions(@CurrentUser() user: AuthUser, @Query() query: MissionListQueryDto) {
    return this.learning.listMissions(user, query);
  }

  @Get('sketch/templates')
  sketchTemplates(
    @CurrentUser() user: AuthUser,
    @Query() query: SketchTemplateQueryDto,
  ) {
    return this.learning.listSketchTemplates(user, query);
  }

  @Get('sketch/submissions')
  sketchSubmissions(
    @CurrentUser() user: AuthUser,
    @Query() query: CursorPageQueryDto,
  ) {
    return this.learning.listSketchSubmissions(user, query);
  }

  @Get('sketch-challenge/levels')
  sketchChallengeLevels(@CurrentUser() user: AuthUser) {
    return this.learning.listSketchChallengeLevels(user);
  }

  @Post('sketch-challenge/complete')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  completeSketchChallenge(
    @CurrentUser() user: AuthUser,
    @Body() body: CompleteSketchChallengeDto,
  ) {
    return this.learning.completeSketchChallenge(user, body);
  }

  @Post('sketch-challenge/submissions/:submission_id/artwork')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @UseInterceptors(FileInterceptor('image', {
    storage: memoryStorage(),
    limits: { fileSize: 2 * 1024 * 1024 },
    fileFilter: (_, file, callback) => callback(null, file.mimetype === 'image/png'),
  }))
  saveSketchArtwork(
    @CurrentUser() user: AuthUser,
    @Param('submission_id', new ParseUUIDPipe()) submissionId: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.learning.saveSketchArtwork(user, submissionId, file);
  }

  @Post('classrooms/join')
  joinClassroom(
    @CurrentUser() user: AuthUser,
    @Body() body: JoinClassroomDto,
  ) {
    return this.learning.joinClassroom(user, body);
  }

  @Get('explore/activities')
  exploreActivities(@CurrentUser() user: AuthUser) {
    return this.learning.exploreActivities(user);
  }

  @Get('explore/questions')
  exploreQuestions(
    @CurrentUser() user: AuthUser,
    @Query() query: ExploreQuestionQueryDto,
  ) {
    return this.learning.listExploreQuestions(user, query);
  }

  @Get('explore/stages')
  exploreStages(@CurrentUser() user: AuthUser) {
    return this.learning.exploreStages(user);
  }

  @Post('explore/attempts')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  submitExploreAttempt(
    @CurrentUser() user: AuthUser,
    @Body() body: SubmitExploreAttemptDto,
  ) {
    return this.learning.submitExploreAttempt(user, body);
  }

  @Get('stories')
  stories(@CurrentUser() user: AuthUser, @Query() query: CursorPageQueryDto) {
    return this.learning.listStories(user, query);
  }

  @Get('stories/:story_id')
  story(
    @CurrentUser() user: AuthUser,
    @Param('story_id', new ParseUUIDPipe()) storyId: string,
  ) {
    return this.learning.getStory(user, storyId);
  }

  @Get('history')
  history(@CurrentUser() user: AuthUser, @Query() query: HistoryQueryDto) {
    return this.learning.history(user, query);
  }

  @Delete('history')
  hideAllHistory(@CurrentUser() user: AuthUser) {
    return this.learning.hideAllHistory(user);
  }

  @Delete('history/:type/:item_id')
  hideHistoryItem(
    @CurrentUser() user: AuthUser,
    @Param('type', new ParseEnumPipe(HISTORY_TYPES)) type: HistoryType,
    @Param('item_id', ParseUUIDPipe) itemId: string,
  ) {
    return this.learning.hideHistoryItem(user, type, itemId);
  }

  @Get('progress/summary')
  progressSummary(@CurrentUser() user: AuthUser) {
    return this.learning.progressSummary(user);
  }

  @Get('badges')
  badges(@CurrentUser() user: AuthUser) {
    return this.learning.listBadges(user);
  }

  /** Badge yang baru didapat, untuk popup perayaan di aplikasi. */
  @Post('badges/check')
  checkBadges(@CurrentUser() user: AuthUser) {
    return this.learning.takeNewBadges(user);
  }

  @Get('leaderboard')
  leaderboard(@CurrentUser() user: AuthUser) {
    return this.learning.leaderboard(user);
  }
}
