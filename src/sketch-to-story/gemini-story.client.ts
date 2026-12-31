import { Injectable, Logger } from '@nestjs/common';

export const STORY_SCENE_THEMES = [
  'village',
  'forest',
  'ocean',
  'sky',
  'home',
  'space',
  'default_stage',
] as const;
export type StorySceneThemeWire = (typeof STORY_SCENE_THEMES)[number];

export const STORY_MOTION_TYPES = [
  'idle_bounce',
  'walk_hop',
  'drive_slide',
  'fly_float',
  'swim_wave',
  'celebrate_spin',
] as const;
export type StoryMotionTypeWire = (typeof STORY_MOTION_TYPES)[number];

export const STORY_SFX_TYPES = [
  'none',
  'sparkle',
  'boing',
  'horn',
  'birds',
  'splash',
] as const;
export type StorySfxTypeWire = (typeof STORY_SFX_TYPES)[number];

export interface GeneratedStoryScene {
  teks: string;
  scene_theme: StorySceneThemeWire;
  motion_type: StoryMotionTypeWire;
  sfx_type: StorySfxTypeWire;
}

export interface GeneratedStoryResult {
  judul: string;
  pesan_moral: string;
  detected_object: string;
  scenes: GeneratedStoryScene[];
}

const KEY_COOLDOWN_MS = 60_000;

@Injectable()
export class GeminiStoryClient {
  private readonly logger = new Logger(GeminiStoryClient.name);
  private readonly keyCooldownUntil = new Map<string, number>();

  async generateFromImage(
    buffer: Buffer,
    mimeType: string,
  ): Promise<GeneratedStoryResult> {
    return this.callGemini(
      this.buildImageRequestBody(
        buffer.toString('base64'),
        mimeType || 'image/jpeg',
      ),
    );
  }

  async generateFromDetectedObject(
    detectedObject: string,
    mlTitle?: string,
    mlStoryText?: string,
  ): Promise<GeneratedStoryResult> {
    if (this.resolveApiKeys().length === 0) {
      return GeminiStoryClient.buildStoryFromObjectFallback(
        detectedObject,
        mlTitle,
        mlStoryText,
      );
    }

    try {
      return await this.callGemini(
        this.buildTextOnlyRequestBody(detectedObject, mlTitle, mlStoryText),
      );
    } catch (error) {
      this.logger.warn(
        `Gemini text-only fallback ke template lokal untuk "${detectedObject}": ${error}`,
      );
      return GeminiStoryClient.buildStoryFromObjectFallback(
        detectedObject,
        mlTitle,
        mlStoryText,
      );
    }
  }

  private async callGemini(
    requestBody: Record<string, unknown>,
  ): Promise<GeneratedStoryResult> {
    const keys = this.orderedApiKeys();
    if (keys.length === 0) {
      throw new Error('GEMINI_API_KEY belum dikonfigurasi di backend.');
    }

    const model = process.env['GEMINI_MODEL']?.trim() || 'gemini-2.5-flash';
    let lastError: Error | null = null;

    for (let i = 0; i < keys.length; i++) {
      const apiKey = keys[i]!;
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(requestBody),
          signal: AbortSignal.timeout(25_000),
        });

        if (!response.ok) {
          const text = await response.text();
          this.logger.warn(
            `Gemini key #${i + 1} (${this.maskKey(apiKey)}) HTTP ${response.status}: ${text.slice(0, 200)}`,
          );
          lastError = new Error(`Gemini API gagal dengan status ${response.status}`);
          if (this.shouldTryNextKey(response.status) && i < keys.length - 1) {
            this.keyCooldownUntil.set(apiKey, Date.now() + KEY_COOLDOWN_MS);
            continue;
          }
          throw lastError;
        }

        const payload = (await response.json()) as {
          candidates?: Array<{
            content?: { parts?: Array<{ text?: string }> };
          }>;
        };

        const rawText = payload.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!rawText) {
          throw new Error('Response Gemini tidak berisi kandidat teks.');
        }

        this.keyCooldownUntil.delete(apiKey);
        return GeminiStoryClient.parseAndNormalize(JSON.parse(rawText));
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (i < keys.length - 1) {
          this.keyCooldownUntil.set(apiKey, Date.now() + KEY_COOLDOWN_MS);
          continue;
        }
        throw lastError;
      }
    }

    throw lastError ?? new Error('GEMINI_API_KEY belum dikonfigurasi di backend.');
  }

  private resolveApiKeys(): string[] {
    const rawValues = [
      process.env['GEMINI_API_KEY'],
      process.env['GEMINI_API_KEYS'],
      ...Array.from({ length: 10 }, (_, idx) => process.env[`GEMINI_API_KEY_${idx + 1}`]),
    ];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of rawValues) {
      if (!raw) continue;
      for (const part of raw.split(/[\s,;]+/)) {
        const clean = part.trim();
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          result.push(clean);
        }
      }
    }
    return result;
  }

  private orderedApiKeys(): string[] {
    const keys = this.resolveApiKeys();
    if (keys.length <= 1) return keys;
    const now = Date.now();
    const active = keys.filter((k) => (this.keyCooldownUntil.get(k) ?? 0) <= now);
    const cooled = keys.filter((k) => (this.keyCooldownUntil.get(k) ?? 0) > now);
    return [...active, ...cooled];
  }

  private shouldTryNextKey(status: number): boolean {
    return status === 400 || status === 401 || status === 403 || status === 429 || status >= 500;
  }

  private maskKey(key: string): string {
    if (key.length <= 8) return '***';
    return `${key.slice(0, 6)}...${key.slice(-4)}`;
  }

  static buildStoryFromObjectFallback(
    detectedObject: string,
    mlTitle?: string,
    mlStoryText?: string,
  ): GeneratedStoryResult {
    const cleanObject = detectedObject.trim() || 'teman kecil';
    const lower = cleanObject.toLowerCase();

    let sceneTheme: StorySceneThemeWire = 'village';
    let motionType: StoryMotionTypeWire = 'walk_hop';
    let sfxType: StorySfxTypeWire = 'sparkle';

    if (/(ikan|paus|lumba|kapal|perahu|fish|whale|boat)/.test(lower)) {
      sceneTheme = 'ocean';
      motionType = 'swim_wave';
      sfxType = 'splash';
    } else if (/(burung|pesawat|kupu|lebah|bird|plane|butterfly)/.test(lower)) {
      sceneTheme = 'sky';
      motionType = 'fly_float';
      sfxType = 'birds';
    } else if (/(mobil|bus|kereta|sepeda|truk|car|train|truck)/.test(lower)) {
      sceneTheme = 'village';
      motionType = 'drive_slide';
      sfxType = 'horn';
    } else if (/(roket|bintang|bulan|planet|astronot|rocket|space)/.test(lower)) {
      sceneTheme = 'space';
      motionType = 'fly_float';
      sfxType = 'sparkle';
    }

    const firstText =
      mlStoryText?.trim() ||
      `Di suatu pagi yang cerah, ${cleanObject} memulai petualangan kecilnya dengan penuh semangat.`;

    return {
      judul: mlTitle?.trim() || `Petualangan ${cleanObject}`,
      pesan_moral: 'Selalu berani mencoba hal baik dan ramah kepada semua teman.',
      detected_object: cleanObject,
      scenes: [
        {
          teks: firstText,
          scene_theme: sceneTheme,
          motion_type: motionType,
          sfx_type: sfxType,
        },
        {
          teks: `Akhirnya ${cleanObject} berhasil menyelesaikan petualangannya dan merayakan bersama semua teman!`,
          scene_theme: 'forest',
          motion_type: 'celebrate_spin',
          sfx_type: 'sparkle',
        },
      ],
    };
  }

  static parseAndNormalize(raw: unknown): GeneratedStoryResult {
    const obj =
      raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};

    const judul =
      typeof obj['judul'] === 'string' && obj['judul'].trim()
        ? obj['judul'].trim()
        : 'Cerita dari Gambarmu';

    const pesanMoral =
      typeof obj['pesan_moral'] === 'string' && obj['pesan_moral'].trim()
        ? obj['pesan_moral'].trim()
        : 'Berbuat baik selalu membawa kebahagiaan.';

    const detectedObject =
      typeof obj['detected_object'] === 'string' && obj['detected_object'].trim()
        ? obj['detected_object'].trim()
        : 'gambar anak';

    const rawScenes = Array.isArray(obj['scenes']) ? obj['scenes'] : [];
    const scenes: GeneratedStoryScene[] = rawScenes
      .filter((item): item is Record<string, unknown> =>
        Boolean(item && typeof item === 'object'),
      )
      .map((scene) => ({
        teks:
          typeof scene['teks'] === 'string' ? scene['teks'].trim() : '',
        scene_theme: GeminiStoryClient.normalizeEnum(
          scene['scene_theme'],
          STORY_SCENE_THEMES,
          'default_stage',
        ),
        motion_type: GeminiStoryClient.normalizeEnum(
          scene['motion_type'],
          STORY_MOTION_TYPES,
          'idle_bounce',
        ),
        sfx_type: GeminiStoryClient.normalizeEnum(
          scene['sfx_type'],
          STORY_SFX_TYPES,
          'none',
        ),
      }))
      .filter((scene) => scene.teks.length > 0);

    if (scenes.length === 0) {
      throw new Error('Gemini tidak mengembalikan adegan cerita.');
    }

    return {
      judul,
      pesan_moral: pesanMoral,
      detected_object: detectedObject,
      scenes,
    };
  }

  private static normalizeEnum<T extends string>(
    value: unknown,
    allowed: readonly T[],
    fallback: T,
  ): T {
    if (typeof value !== 'string') return fallback;
    const normalized = value.trim().toLowerCase();
    const match = allowed.find((item) => item === normalized);
    return match ?? fallback;
  }

  private buildTextOnlyRequestBody(
    detectedObject: string,
    mlTitle?: string,
    mlStoryText?: string,
  ) {
    const contextHint = mlStoryText
      ? ` Referensi awal dari ML: judul="${mlTitle ?? ''}", cerita="${mlStoryText}".`
      : '';

    return {
      systemInstruction: {
        parts: [
          {
            text:
              'Kamu adalah pendongeng anak-anak Indonesia yang hangat, kreatif, ' +
              'dan ramah anak usia 4-9 tahun. Buat cerita pendek berbahasa Indonesia ' +
              'yang ceria, positif, bebas kekerasan/unsur menakutkan, dan terdiri dari 2 sampai 3 adegan singkat.',
          },
        ],
      },
      contents: [
        {
          parts: [
            {
              text:
                `Objek yang digambar anak terdeteksi oleh ML adalah "${detectedObject}".` +
                contextHint +
                ' Buat cerita interaktif tentang objek tersebut dan pilih scene_theme, ' +
                'motion_type, serta sfx_type yang paling cocok untuk setiap adegan.',
            },
          ],
        },
      ],
      generationConfig: this.buildGenerationConfig(),
    };
  }

  private buildImageRequestBody(base64Image: string, mimeType: string) {
    return {
      systemInstruction: {
        parts: [
          {
            text:
              'Kamu adalah pendongeng anak-anak Indonesia yang hangat, kreatif, ' +
              'dan ramah anak usia 4-9 tahun. Amati gambar anak yang dikirim, lalu ' +
              'buat cerita pendek berbahasa Indonesia yang ceria, positif, bebas ' +
              'kekerasan/unsur menakutkan, dan terdiri dari 2 sampai 3 adegan singkat.',
          },
        ],
      },
      contents: [
        {
          parts: [
            {
              text:
                'Buat cerita interaktif dari gambar anak ini. Identifikasi objek utama ' +
                '(detected_object) dan pilih scene_theme, motion_type, serta sfx_type ' +
                'yang paling cocok untuk setiap adegan.',
            },
            {
              inline_data: {
                mime_type: mimeType,
                data: base64Image,
              },
            },
          ],
        },
      ],
      generationConfig: this.buildGenerationConfig(),
    };
  }

  private buildGenerationConfig() {
    return {
      temperature: 0.8,
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        required: ['judul', 'pesan_moral', 'detected_object', 'scenes'],
        properties: {
          judul: { type: 'STRING' },
          pesan_moral: { type: 'STRING' },
          detected_object: { type: 'STRING' },
          scenes: {
            type: 'ARRAY',
            minItems: 2,
            maxItems: 3,
            items: {
              type: 'OBJECT',
              required: ['teks', 'scene_theme', 'motion_type', 'sfx_type'],
              properties: {
                teks: { type: 'STRING' },
                scene_theme: {
                  type: 'STRING',
                  enum: [...STORY_SCENE_THEMES],
                },
                motion_type: {
                  type: 'STRING',
                  enum: [...STORY_MOTION_TYPES],
                },
                sfx_type: {
                  type: 'STRING',
                  enum: [...STORY_SFX_TYPES],
                },
              },
            },
          },
        },
      },
    };
  }
}
