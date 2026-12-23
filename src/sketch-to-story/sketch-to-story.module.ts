import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { SupabaseAdminService } from '../common/supabase/supabase-admin.service.js';
import { LearningModule } from '../learning/learning.module.js';
import { GeminiStoryClient } from './gemini-story.client.js';
import { SketchToStoryController } from './sketch-to-story.controller.js';
import { SketchToStoryService } from './sketch-to-story.service.js';

@Module({
  imports: [AuthModule, LearningModule],
  controllers: [SketchToStoryController],
  providers: [SketchToStoryService, GeminiStoryClient, SupabaseAdminService],
})
export class SketchToStoryModule {}
