import { ForbiddenException } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AuthUser } from '../auth/auth.types.js';
import type { SupabaseAdminService } from '../common/supabase/supabase-admin.service.js';
import type { GeminiStoryClient } from './gemini-story.client.js';
import { SketchToStoryService } from './sketch-to-story.service.js';

const dummyUser: AuthUser = {
  id: '00000000-0000-0000-0000-000000000001',
  email: 'anak@sketchoo.id',
  role: 'authenticated',
};

const dummyFile = {
  originalname: 'sketch.png',
  mimetype: 'image/png',
  size: 4,
  buffer: Buffer.from([137, 80, 78, 71]),
} as Express.Multer.File;

function createMockSupabase() {
  return {
    getClient: () => ({
      from: () => ({
        insert: async () => ({ error: null }),
      }),
    }),
  } as unknown as SupabaseAdminService;
}

describe('SketchToStoryService.generateStory (ML-first -> Gemini fallback)', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('uses ML detected_object via ml+gemini when ML succeeds', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ detected_object: 'mobil merah', confidence: 0.91 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as typeof fetch;

    const generateFromDetectedObject = vi.fn().mockResolvedValue({
      judul: 'Mobil Merah Lincah',
      pesan_moral: 'Selalu hati-hati di jalan.',
      detected_object: 'mobil merah',
      scenes: [
        {
          teks: 'Mobil merah melaju di desa.',
          scene_theme: 'village',
          motion_type: 'drive_slide',
          sfx_type: 'horn',
        },
      ],
    });
    const generateFromImage = vi.fn();

    const service = new SketchToStoryService(
      createMockSupabase(),
      {
        generateFromDetectedObject,
        generateFromImage,
      } as unknown as GeminiStoryClient,
    );

    const result = await service.generateStory(dummyUser, dummyFile);

    expect(result.provider).toBe('ml+gemini');
    expect(result.detected_object).toBe('mobil merah');
    expect(generateFromDetectedObject).toHaveBeenCalledWith(
      'mobil merah',
      undefined,
      undefined,
    );
    expect(generateFromImage).not.toHaveBeenCalled();
  });

  it('falls back to Gemini Vision when ML returns unknown or low confidence', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({ detected_object: 'unknown', confidence: 0.15 }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as typeof fetch;

    const generateFromDetectedObject = vi.fn();
    const generateFromImage = vi.fn().mockResolvedValue({
      judul: 'Roket Bintang',
      pesan_moral: 'Jangan takut bermimpi tinggi.',
      detected_object: 'roket',
      scenes: [
        {
          teks: 'Roket terbang ke bulan.',
          scene_theme: 'space',
          motion_type: 'fly_float',
          sfx_type: 'sparkle',
        },
      ],
    });

    const service = new SketchToStoryService(
      createMockSupabase(),
      {
        generateFromDetectedObject,
        generateFromImage,
      } as unknown as GeminiStoryClient,
    );

    const result = await service.generateStory(dummyUser, dummyFile);

    expect(result.provider).toBe('gemini');
    expect(result.judul).toBe('Roket Bintang');
    expect(generateFromImage).toHaveBeenCalledTimes(1);
    expect(generateFromDetectedObject).not.toHaveBeenCalled();
  });

  it('falls back to Gemini Vision when ML service is unreachable', async () => {
    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(new Error('ECONNREFUSED')) as typeof fetch;

    const generateFromImage = vi.fn().mockResolvedValue({
      judul: 'Kucing Ceria',
      pesan_moral: 'Sayangi sesama.',
      detected_object: 'kucing',
      scenes: [
        {
          teks: 'Kucing melompat di taman.',
          scene_theme: 'forest',
          motion_type: 'walk_hop',
          sfx_type: 'birds',
        },
      ],
    });

    const service = new SketchToStoryService(
      createMockSupabase(),
      {
        generateFromDetectedObject: vi.fn(),
        generateFromImage,
      } as unknown as GeminiStoryClient,
    );

    const result = await service.generateStory(dummyUser, dummyFile);

    expect(result.provider).toBe('gemini');
    expect(result.detected_object).toBe('kucing');
    expect(generateFromImage).toHaveBeenCalledTimes(1);

    // Request berikutnya dalam masa cooldown langsung fallback ke Gemini tanpa memanggil ML lagi.
    await service.generateStory(dummyUser, dummyFile);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(generateFromImage).toHaveBeenCalledTimes(2);
  });

  it('rejects admin and superadmin accounts from generateStory', async () => {
    const service = new SketchToStoryService(
      createMockSupabase(),
      {
        generateFromDetectedObject: vi.fn(),
        generateFromImage: vi.fn(),
      } as unknown as GeminiStoryClient,
    );

    const adminUser = {
      ...dummyUser,
      app_metadata: { role: 'admin' },
    } as AuthUser;
    const superadminUser = {
      ...dummyUser,
      app_metadata: { role: 'superadmin' },
    } as AuthUser;

    await expect(service.generateStory(adminUser, dummyFile)).rejects.toThrow(
      ForbiddenException,
    );
    await expect(
      service.generateStory(superadminUser, dummyFile),
    ).rejects.toThrow(ForbiddenException);
  });
});
