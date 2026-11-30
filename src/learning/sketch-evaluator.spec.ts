import { describe, expect, it } from 'vitest';
import { evaluateSketch } from './sketch-evaluator.js';
import { getSketchTemplate, type SketchTemplate } from './sketch-templates.js';

const LEVELS = ['bebek', 'kucing', 'ikan', 'kupu_kupu', 'kura_kura'] as const;

function templateFor(levelId: string): SketchTemplate {
  const template = getSketchTemplate(levelId);
  if (!template) throw new Error(`missing template: ${levelId}`);
  return template;
}

function trace(template: SketchTemplate): number[][][] {
  return template.parts.map((part) => part.points.map(([x, y]) => [x, y]));
}

describe('evaluateSketch', () => {
  it('memberi 3 bintang untuk jiplakan yang mengikuti seluruh template', () => {
    for (const levelId of LEVELS) {
      const template = templateFor(levelId);
      const result = evaluateSketch(trace(template), template);
      expect(result.stars, levelId).toBe(3);
      expect(result.score, levelId).toBe(20);
      expect(result.coverage, levelId).toBeGreaterThanOrEqual(0.99);
      expect(result.precision, levelId).toBe(1);
    }
  });

  it('memberi 0 bintang untuk kanvas kosong', () => {
    const result = evaluateSketch([], templateFor('bebek'));
    expect(result.stars).toBe(0);
    expect(result.score).toBe(0);
    expect(result.feedback).toContain('belum mengikuti garis');
  });

  it('memberi 0 bintang untuk satu coretan pendek/acak', () => {
    const result = evaluateSketch(
      [
        [
          [0.08, 0.09],
          [0.16, 0.14],
        ],
      ],
      templateFor('bebek'),
    );
    expect(result.stars).toBe(0);
    expect(result.score).toBe(0);
  });

  it('memberi 0 bintang untuk scribble panjang yang tidak mengikuti garis', () => {
    const zigzag: number[][] = [];
    for (let row = 0; row < 8; row += 1) {
      const y = 0.06 + row * 0.12;
      zigzag.push([0.05, y], [0.95, y]);
    }
    const result = evaluateSketch([zigzag], templateFor('bebek'));
    expect(result.stars).toBe(0);
    expect(result.score).toBe(0);
    expect(result.precision).toBeLessThan(0.55);
  });

  it('memberi 1 bintang kalau hanya badan yang dijiplak', () => {
    const template = templateFor('bebek');
    const bodyOnly = [template.parts[0].points.map(([x, y]) => [x, y])];
    const result = evaluateSketch(bodyOnly, template);
    expect(result.stars).toBe(1);
    expect(result.score).toBe(10);
  });

  it('tidak memberi 3 bintang kalau ada bagian utama yang terlewat', () => {
    const template = templateFor('bebek');
    const strokes = trace(template);
    // Badan (part 0) hanya dijiplak 60%.
    strokes[0] = strokes[0].slice(0, Math.floor(strokes[0].length * 0.6));
    const result = evaluateSketch(strokes, template);
    expect(result.stars).toBe(2);
    expect(result.majorPartCoverage).toBeLessThan(0.8);
  });

  it('tidak memberi 3 bintang kalau coretan rapi tapi ada coretan liar', () => {
    const template = templateFor('bebek');
    const strokes = trace(template);
    strokes.push([
      [0.05, 0.95],
      [0.2, 0.75],
      [0.4, 0.9],
      [0.6, 0.7],
      [0.8, 0.9],
      [0.95, 0.7],
    ]);
    const result = evaluateSketch(strokes, template);
    expect(result.stars).toBe(2);
    expect(result.precision).toBeLessThan(0.85);
  });

  it('memberi 2 bintang kalau ada lubang besar di badan', () => {
    const template = templateFor('bebek');
    const body = template.parts[0];
    const from = Math.floor(body.points.length * 0.3);
    const to = Math.floor(body.points.length * 0.7);
    const strokes = trace(template);
    strokes[0] = [...body.points.slice(0, from), ...body.points.slice(to)].map(
      ([x, y]) => [x, y],
    );
    const result = evaluateSketch(strokes, template);
    expect(result.stars).toBe(2);
    expect(result.majorPartCoverage).toBeLessThan(0.8);
    expect(result.coverage).toBeGreaterThanOrEqual(0.75);
  });

  it('masih memberi 3 bintang untuk getaran tangan kecil di dalam toleransi', () => {
    const template = templateFor('kura_kura');
    const strokes = trace(template).map((stroke) =>
      stroke.map(([x, y], index) => [
        x + (index % 2 === 0 ? 0.012 : -0.012),
        y + (index % 2 === 0 ? -0.008 : 0.008),
      ]),
    );
    const result = evaluateSketch(strokes, template);
    expect(result.stars).toBe(3);
  });

  it('menolak data strokes yang bukan array titik valid', () => {
    const template = templateFor('bebek');
    expect(evaluateSketch('bukan array', template).stars).toBe(0);
    expect(evaluateSketch([[['a', 'b']]], template).stars).toBe(0);
    expect(
      evaluateSketch(
        [
          [
            [Number.NaN, 0.2],
            [0.3, 0.2],
          ],
        ],
        template,
      ).stars,
    ).toBe(0);
  });

  it('memberi skor dan feedback yang sesuai dengan jumlah bintang', () => {
    const template = templateFor('bebek');
    const three = evaluateSketch(trace(template), template);
    expect(three.score).toBe(20);
    expect(three.feedback).toContain('Sempurna');

    const zero = evaluateSketch([], template);
    expect(zero.score).toBe(0);
    expect(zero.feedback).toContain('coba lagi');
  });
});
