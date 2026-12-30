import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { ArtworkStorageService } from '../common/supabase/artwork-storage.service.js';
import { SupabaseAdminService } from '../common/supabase/supabase-admin.service.js';
import { BadgeService } from './badge.service.js';
import { LearningController } from './learning.controller.js';
import { LearningService } from './learning.service.js';

@Module({
  imports: [AuthModule],
  controllers: [LearningController],
  providers: [LearningService, BadgeService, ArtworkStorageService, SupabaseAdminService],
  exports: [LearningService, ArtworkStorageService],
})
export class LearningModule {}
