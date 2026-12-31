import { afterEach, describe, expect, it, vi } from 'vitest';
import { GeminiStoryClient } from './gemini-story.client.js';

describe('GeminiStoryClient.parseAndNormalize', () => {
  it('parses valid structured story JSON and preserves supported enums', () => {
    const result = GeminiStoryClient.parseAndNormalize({
      judul: 'Mobil Merah Pemberani',
      pesan_moral: 'Selalu bantu teman yang membutuhkan.',
      detected_object: 'mobil merah',
      scenes: [
        {
          teks: 'Mobil merah melaju di jalan desa.',
          scene_theme: 'village',
          motion_type: 'drive_slide',
          sfx_type: 'horn',
        },
        {
          teks: 'Semua teman bersorak gembira.',
          scene_theme: 'forest',
          motion_type: 'celebrate_spin',
          sfx_type: 'sparkle',
        },
      ],
    });

    expect(result.judul).toBe('Mobil Merah Pemberani');
    expect(result.detected_object).toBe('mobil merah');
    expect(result.scenes).toHaveLength(2);
    expect(result.scenes[0].scene_theme).toBe('village');
    expect(result.scenes[0].motion_type).toBe('drive_slide');
    expect(result.scenes[0].sfx_type).toBe('horn');
  });

  it('normalizes unknown enum values to safe fallbacks', () => {
    const result = GeminiStoryClient.parseAndNormalize({
      judul: 'Judul',
      pesan_moral: 'Moral',
      detected_object: 'kucing',
      scenes: [
        {
          teks: 'Adegan satu',
          scene_theme: 'volcano',
          motion_type: 'backflip',
          sfx_type: 'explosion',
        },
      ],
    });

    expect(result.scenes[0].scene_theme).toBe('default_stage');
    expect(result.scenes[0].motion_type).toBe('idle_bounce');
    expect(result.scenes[0].sfx_type).toBe('none');
  });

  it('throws when scenes array is empty', () => {
    expect(() =>
      GeminiStoryClient.parseAndNormalize({
        judul: 'Kosong',
        pesan_moral: 'Moral',
        scenes: [],
      }),
    ).toThrow();
  });
});

describe('GeminiStoryClient multi-key fallback', () => {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env['GEMINI_API_KEY'];
  const originalKeys = process.env['GEMINI_API_KEYS'];

  afterEach(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env['GEMINI_API_KEY'];
    else process.env['GEMINI_API_KEY'] = originalKey;
    if (originalKeys === undefined) delete process.env['GEMINI_API_KEYS'];
    else process.env['GEMINI_API_KEYS'] = originalKeys;
    vi.restoreAllMocks();
  });

  it('rotates to backup key when primary key returns 429 and remembers working key', async () => {
    process.env['GEMINI_API_KEY'] = 'key-primary, key-backup';
    delete process.env['GEMINI_API_KEYS'];

    const usedKeys: string[] = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const key = url.searchParams.get('key') ?? '';
      usedKeys.push(key);
      if (key === 'key-primary') {
        return new Response('quota exceeded', { status: 429 });
      }
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      judul: 'Kucing Pintar',
                      pesan_moral: 'Rajin belajar.',
                      scenes: [
                        {
                          teks: 'Kucing membaca buku.',
                          scene_theme: 'home',
                          motion_type: 'idle_bounce',
                          sfx_type: 'sparkle',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;

    const client = new GeminiStoryClient();
    const res1 = await client.generateFromDetectedObject('kucing');
    expect(res1.judul).toBe('Kucing Pintar');
    expect(usedKeys).toEqual(['key-primary', 'key-backup']);

    // Request kedua langsung pakai backup tanpa memukul primary lagi selama cooldown.
    const res2 = await client.generateFromDetectedObject('kucing');
    expect(res2.judul).toBe('Kucing Pintar');
    expect(usedKeys).toEqual(['key-primary', 'key-backup', 'key-backup']);
  });
});
