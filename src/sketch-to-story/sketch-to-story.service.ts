import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import type { AuthUser } from '../auth/auth.types.js';
import { ArtworkStorageService } from '../common/supabase/artwork-storage.service.js';
import { SupabaseAdminService } from '../common/supabase/supabase-admin.service.js';
import { LearningService } from '../learning/learning.service.js';
import type {
  GenerateStoryResponseDto,
  StoryStatusResponseDto,
  SubmitImageResponseDto,
  UpdateStoryFromMlDto,
} from './dto/sketch-to-story.dto.js';
import {
  GeminiStoryClient,
  type GeneratedStoryResult,
} from './gemini-story.client.js';

/** URL FastAPI ML service */
const ML_SERVICE_URL = process.env['ML_SERVICE_URL'] ?? 'http://localhost:8000';
const ML_PREDICT_TIMEOUT_MS = 4_000;
const ML_UNAVAILABLE_COOLDOWN_MS = 60_000;
const ML_CONFIDENCE_THRESHOLD = 0.4;
const UNRECOGNIZED_LABELS = new Set([
  '',
  'unknown',
  'unrecognized',
  'tidak diketahui',
  'none',
  'null',
]);

interface MlPredictPayload {
  detected_object?: string;
  label?: string;
  confidence?: number;
  title?: string;
  story_text?: string;
  scenes?: unknown;
}

@Injectable()
export class SketchToStoryService {
  private readonly logger = new Logger(SketchToStoryService.name);
  private mlUnavailableUntil = 0;

  constructor(
    private readonly supabase: SupabaseAdminService,
    private readonly gemini: GeminiStoryClient,
    @Optional() private readonly learning?: LearningService,
    @Optional() private readonly artworks?: ArtworkStorageService,
  ) {}

  // ── Generate cerita: ML-first, fallback ke Gemini Vision ─────────────────

  async generateStory(
    user: AuthUser,
    file?: Express.Multer.File,
  ): Promise<GenerateStoryResponseDto> {
    this.requireLearner(user);
    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new BadRequestException('File gambar wajib dikirim.');
    }

    const storyId = uuidv4();
    this.logger.log(
      `[sketch-to-story] generate user=${user.id} ` +
        `file=${file.originalname} size=${file.size}B`,
    );

    let generated: GeneratedStoryResult | null = null;
    let provider: 'ml' | 'ml+gemini' | 'gemini' = 'gemini';

    // 1. Coba deteksi gambar lewat ML service terlebih dahulu.
    const mlResult = await this._tryMlPredict(file);
    if (mlResult) {
      if (Array.isArray(mlResult.scenes) && mlResult.scenes.length > 0) {
        generated = GeminiStoryClient.parseAndNormalize({
          judul: mlResult.title ?? `Petualangan ${mlResult.detectedObject}`,
          pesan_moral: 'Berbuat baik selalu membawa kebahagiaan.',
          detected_object: mlResult.detectedObject,
          scenes: mlResult.scenes,
        });
        provider = 'ml';
      } else {
        generated = await this.gemini.generateFromDetectedObject(
          mlResult.detectedObject,
          mlResult.title,
          mlResult.storyText,
        );
        provider = 'ml+gemini';
      }
      this.logger.log(
        `[sketch-to-story] ML detected "${mlResult.detectedObject}" ` +
          `provider=${provider} story=${storyId}`,
      );
    }

    // 2. Jika ML tidak bisa mendeteksi atau tidak aktif, lempar ke Gemini Vision.
    if (!generated) {
      this.logger.log(
        `[sketch-to-story] ML unavailable/unrecognized -> fallback Gemini Vision story=${storyId}`,
      );
      generated = await this.gemini
        .generateFromImage(file.buffer, file.mimetype)
        .catch((err) => {
          this.logger.error(`[sketch-to-story] Gemini generate failed: ${err}`);
          throw new ServiceUnavailableException(
            'Gagal membuat cerita dari gambar. Coba lagi.',
          );
        });
      provider = 'gemini';
    }

    // Best-effort simpan ke Supabase agar riwayat tetap tercatat.
    const storyText = generated.scenes.map((s) => s.teks).join('\n\n');
    const imagePath =
      (await this.artworks?.save(user.id, 'story', storyId, file)) ?? null;
    try {
      const { error } = await this.supabase.getClient().from('stories').insert({
        id: storyId,
        user_id: user.id,
        status: 'completed',
        title: generated.judul.slice(0, 200),
        story_text: storyText,
        detected_object: generated.detected_object.slice(0, 200),
        provider,
        model:
          provider === 'ml'
            ? 'sketchoo-ml'
            : process.env['GEMINI_MODEL']?.trim() || 'gemini-2.5-flash',
        image_url: imagePath,
      });
      if (error) {
        this.logger.warn(
          `[sketch-to-story] history insert skipped: ${error.message}`,
        );
      }
    } catch (err) {
      this.logger.warn(`[sketch-to-story] history insert error: ${err}`);
    }

    if (this.learning) {
      await this.learning.incrementDailyMissionProgress(user.id, 'story');
    }

    return {
      story_id: storyId,
      judul: generated.judul,
      pesan_moral: generated.pesan_moral,
      detected_object: generated.detected_object,
      provider,
      scenes: generated.scenes,
    };
  }

  // ── Submit gambar dari Flutter ─────────────────────────────────────────────

  async submitImage(
    user: AuthUser,
    file: Express.Multer.File,
  ): Promise<SubmitImageResponseDto> {
    this.requireLearner(user);
    const storyId = uuidv4();

    this.logger.log(
      `[sketch-to-story] submit user=${user.id} ` +
        `file=${file.originalname} size=${file.size}B`,
    );

    const { error } = await this.supabase.getClient().from('stories').insert({
      id: storyId,
      user_id: user.id,
      status: 'pending',
      title: null,
      story_text: null,
      detected_object: null,
      image_url: null,
    });

    if (error) {
      this.logger.error(`[sketch-to-story] insert failed: ${error.message}`);
      throw new ServiceUnavailableException(
        'Gagal menyimpan data gambar. Coba lagi.',
      );
    }

    void this._forwardToMlService(storyId, file);

    return {
      story_id: storyId,
      status: 'pending',
      message:
        'Gambar diterima! Ceritamu sedang diproses. ' +
        'Cek statusnya sebentar lagi.',
    };
  }

  // ── Polling status story ───────────────────────────────────────────────────

  async getStoryStatus(
    user: AuthUser,
    storyId: string,
  ): Promise<StoryStatusResponseDto> {
    this.requireLearner(user);
    const { data, error } = await this.supabase
      .getClient()
      .from('stories')
      .select('id, status, title, story_text, detected_object, image_url')
      .eq('id', storyId)
      .eq('user_id', user.id)
      .maybeSingle();

    if (error) {
      this.logger.warn(
        `[sketch-to-story] status query error: ${error.message}`,
      );
      throw new ServiceUnavailableException('Gagal mengambil status cerita.');
    }

    if (!data) {
      throw new NotFoundException('Cerita tidak ditemukan.');
    }
    const [imageUrl] = (await this.artworks?.toUrls([data.image_url])) ?? [];

    return {
      story_id: data.id,
      status: data.status as StoryStatusResponseDto['status'],
      title: data.title ?? undefined,
      story_text: data.story_text ?? undefined,
      detected_object: data.detected_object ?? undefined,
      image_url: imageUrl ?? undefined,
    };
  }

  // ── Callback dari ML service ───────────────────────────────────────────────

  async updateFromMl(
    storyId: string,
    dto: UpdateStoryFromMlDto,
  ): Promise<{ success: boolean }> {
    const { error } = await this.supabase
      .getClient()
      .from('stories')
      .update({
        status: 'completed',
        title: dto.title,
        story_text: dto.story_text,
        detected_object: dto.detected_object,
        image_url: dto.image_url ?? null,
      })
      .eq('id', storyId);

    if (error) {
      this.logger.error(
        `[sketch-to-story] ml-update failed story=${storyId}: ${error.message}`,
      );
      throw new ServiceUnavailableException('Gagal menyimpan hasil ML.');
    }

    this.logger.log(
      `[sketch-to-story] ML completed story=${storyId} ` +
        `object="${dto.detected_object}"`,
    );

    return { success: true };
  }

  // ── Mark failed ───────────────────────────────────────────────────────────

  async markAsFailed(storyId: string): Promise<void> {
    await this.supabase
      .getClient()
      .from('stories')
      .update({ status: 'failed' })
      .eq('id', storyId);

    this.logger.warn(
      `[sketch-to-story] marked as failed story=${storyId}`,
    );
  }

  private requireLearner(user: AuthUser) {
    const role = user.app_metadata?.role;
    if (role === 'admin' || role === 'superadmin') {
      throw new ForbiddenException('Endpoint ini khusus untuk akun pembelajar.');
    }
  }

  // ── Private: ML sync predict & async forward ──────────────────────────────

  private async _tryMlPredict(file: Express.Multer.File): Promise<{
    detectedObject: string;
    title?: string;
    storyText?: string;
    scenes?: unknown[];
  } | null> {
    const mlBaseUrl = (process.env['ML_SERVICE_URL'] ?? ML_SERVICE_URL).trim();
    if (!mlBaseUrl) return null;
    if (Date.now() < this.mlUnavailableUntil) return null;

    const secret = process.env['ML_CALLBACK_SECRET'] ?? '';
    const url = `${mlBaseUrl.replace(/\/$/, '')}/predict`;
    const timeoutMs = Number(process.env['ML_PREDICT_TIMEOUT_MS'] ?? ML_PREDICT_TIMEOUT_MS);
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : ML_PREDICT_TIMEOUT_MS;

    try {
      const body = this._buildMultipartBody(file);
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': body.contentType,
          'x-internal-secret': secret,
        },
        body: new Uint8Array(body.buffer),
        signal: AbortSignal.timeout(effectiveTimeout),
      });

      if (!response.ok) {
        if (response.status >= 500) {
          this.mlUnavailableUntil = Date.now() + ML_UNAVAILABLE_COOLDOWN_MS;
        }
        this.logger.warn(`[sketch-to-story] ML predict HTTP ${response.status}`);
        return null;
      }

      const data = (await response.json()) as MlPredictPayload;
      this.mlUnavailableUntil = 0;
      const rawObject = (data.detected_object ?? data.label ?? '').trim();

      if (UNRECOGNIZED_LABELS.has(rawObject.toLowerCase())) {
        return null;
      }

      if (
        typeof data.confidence === 'number' &&
        data.confidence < ML_CONFIDENCE_THRESHOLD
      ) {
        this.logger.log(
          `[sketch-to-story] ML confidence terlalu rendah (${data.confidence}) untuk "${rawObject}"`,
        );
        return null;
      }

      return {
        detectedObject: rawObject,
        title: typeof data.title === 'string' ? data.title : undefined,
        storyText:
          typeof data.story_text === 'string' ? data.story_text : undefined,
        scenes: Array.isArray(data.scenes) ? data.scenes : undefined,
      };
    } catch (err) {
      this.mlUnavailableUntil = Date.now() + ML_UNAVAILABLE_COOLDOWN_MS;
      this.logger.warn(`[sketch-to-story] ML predict tidak terjangkau: ${err}`);
      return null;
    }
  }

  private _buildMultipartBody(file: Express.Multer.File): {
    contentType: string;
    buffer: Buffer;
  } {
    const boundary = `----FormBoundary${Date.now()}`;
    const filename = file.originalname || 'image.jpg';
    const mimeType = file.mimetype || 'image/jpeg';

    const header = Buffer.from(
      `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="image"; filename="${filename}"\r\n` +
        `Content-Type: ${mimeType}\r\n\r\n`,
    );
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
    return {
      contentType: `multipart/form-data; boundary=${boundary}`,
      buffer: Buffer.concat([header, file.buffer, footer]),
    };
  }

  private async _forwardToMlService(
    storyId: string,
    file: Express.Multer.File,
  ): Promise<void> {
    const secret = process.env['ML_CALLBACK_SECRET'] ?? '';
    const url = `${ML_SERVICE_URL}/predict?story_id=${storyId}`;

    try {
      const body = this._buildMultipartBody(file);

      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': body.contentType,
          'x-internal-secret': secret,
        },
        body: new Uint8Array(body.buffer),
      });

      if (!response.ok) {
        throw new Error(`ML service responded ${response.status}`);
      }

      this.logger.log(
        `[sketch-to-story] forwarded to ML service story=${storyId}`,
      );
    } catch (err) {
      this.logger.error(
        `[sketch-to-story] failed to reach ML service story=${storyId}: ${err}`,
      );
      await this.markAsFailed(storyId);
    }
  }
}
