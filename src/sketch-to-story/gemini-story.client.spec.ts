import { describe, expect, it } from 'vitest';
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
