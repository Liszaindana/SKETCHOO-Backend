import type { SketchTemplate, SketchTemplatePart } from './sketch-templates.js';

export type SketchStars = 0 | 1 | 2 | 3;

export interface SketchEvaluation {
  stars: SketchStars;
  score: 0 | 10 | 15 | 20;
  /** Fraction of user ink that is close to the guide (0–1). */
  precision: number;
  /** Fraction of the guide that is covered by user ink (0–1). */
  coverage: number;
  /** Harmonic mean of precision and coverage. */
  f1: number;
  /** Lowest coverage among parts that make up ≥ 8% of the guide. */
  majorPartCoverage: number;
  feedback: string;
}

export interface SketchEvaluationOptions {
  /**
   * Distance tolerance in normalized units (1 unit = 600 design px).
   * 0.04 ≈ 24 px, roughly two and a half guide stroke widths.
   */
  tolerance?: number;
}

const DEFAULT_TOLERANCE = 0.04;
const USER_POINT_SPACING = 0.008;
const MAX_STROKES = 80;
const MAX_POINTS_PER_STROKE = 500;
const MAX_TOTAL_POINTS = 4_000;
const MAJOR_PART_SHARE = 0.08;
const MIN_INK_SHARE = 0.35;

const SCORE_BY_STARS: Record<SketchStars, 0 | 10 | 15 | 20> = {
  0: 0,
  1: 10,
  2: 15,
  3: 20,
};

const FEEDBACK: Record<SketchStars, string> = {
  0: 'Gambarnya belum mengikuti garis putus-putus. Ayo coba lagi ya!',
  1: 'Masih banyak garis yang belum kamu ikuti. Coba lagi ya!',
  2: 'Bagus! Masih ada bagian yang belum rapi.',
  3: 'Sempurna! Semua garis kamu ikuti dengan rapi.',
};

type Point = readonly [number, number];
type MutablePoint = [number, number];
type Segment = readonly [Point, Point];

function distance(a: Point, b: Point): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function distanceToSegment(point: Point, start: Point, end: Point): number {
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return distance(point, start);
  const t = Math.max(
    0,
    Math.min(
      1,
      ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / lengthSquared,
    ),
  );
  return distance(point, [start[0] + t * dx, start[1] + t * dy]);
}

/**
 * Spatial hash of short line segments. Querying a point checks the
 * neighbouring cells in each direction, which is enough because the cell size
 * equals the tolerance.
 */
class SegmentIndex {
  private readonly cells = new Map<string, Segment[]>();

  constructor(
    segments: readonly Segment[],
    private readonly cellSize: number,
  ) {
    for (const segment of segments) {
      this.add(segment);
    }
  }

  private add([start, end]: Segment): void {
    const minX = Math.min(start[0], end[0]);
    const maxX = Math.max(start[0], end[0]);
    const minY = Math.min(start[1], end[1]);
    const maxY = Math.max(start[1], end[1]);
    const minCellX = Math.floor(minX / this.cellSize);
    const maxCellX = Math.floor(maxX / this.cellSize);
    const minCellY = Math.floor(minY / this.cellSize);
    const maxCellY = Math.floor(maxY / this.cellSize);
    for (let cx = minCellX; cx <= maxCellX; cx += 1) {
      for (let cy = minCellY; cy <= maxCellY; cy += 1) {
        const key = `${cx}:${cy}`;
        const bucket = this.cells.get(key);
        if (bucket) bucket.push([start, end]);
        else this.cells.set(key, [[start, end]]);
      }
    }
  }

  /** True when any segment is within [tolerance] of [point]. */
  isNear(point: Point, tolerance: number): boolean {
    const cellX = Math.floor(point[0] / this.cellSize);
    const cellY = Math.floor(point[1] / this.cellSize);
    const radius = Math.ceil(tolerance / this.cellSize);
    for (let cx = cellX - radius; cx <= cellX + radius; cx += 1) {
      for (let cy = cellY - radius; cy <= cellY + radius; cy += 1) {
        const bucket = this.cells.get(`${cx}:${cy}`);
        if (!bucket) continue;
        for (const [start, end] of bucket) {
          if (distanceToSegment(point, start, end) <= tolerance) return true;
        }
      }
    }
    return false;
  }
}

// ── Input sanitising ────────────────────────────────────────────────────────

function parseStrokes(raw: unknown): MutablePoint[][] {
  if (!Array.isArray(raw)) return [];

  let totalPoints = 0;
  const strokes: MutablePoint[][] = [];

  for (const rawStroke of raw.slice(0, MAX_STROKES)) {
    if (!Array.isArray(rawStroke)) continue;
    const points: MutablePoint[] = [];
    for (const rawPoint of rawStroke.slice(0, MAX_POINTS_PER_STROKE)) {
      if (!Array.isArray(rawPoint) || rawPoint.length < 2) continue;
      const x = Number(rawPoint[0]);
      const y = Number(rawPoint[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      if (x < -0.05 || x > 1.05 || y < -0.05 || y > 1.13) continue;
      points.push([
        Math.max(0, Math.min(1, x)),
        Math.max(0, Math.min(1.09, y)),
      ]);
      totalPoints += 1;
      if (totalPoints >= MAX_TOTAL_POINTS) break;
    }
    if (points.length >= 2) strokes.push(points);
    if (totalPoints >= MAX_TOTAL_POINTS) break;
  }

  return strokes;
}

function resampleStroke(points: readonly Point[]): Point[] {
  if (points.length < 2) return [];
  const length = points.reduce(
    (sum, point, index) =>
      index === 0 ? 0 : sum + distance(points[index - 1], point),
    0,
  );
  if (length <= 0) return [];
  const count = Math.max(2, Math.ceil(length / USER_POINT_SPACING) + 1);
  const step = length / (count - 1);
  const result: Point[] = [points[0]];
  let travelled = 0;
  let target = step;
  let previous = points[0];

  for (
    let index = 1;
    index < points.length && result.length < count;
    index += 1
  ) {
    const current = points[index];
    const segment = distance(previous, current);
    if (segment <= 0) continue;
    while (travelled + segment >= target && result.length < count) {
      const ratio = (target - travelled) / segment;
      result.push([
        previous[0] + (current[0] - previous[0]) * ratio,
        previous[1] + (current[1] - previous[1]) * ratio,
      ]);
      target += step;
    }
    travelled += segment;
    previous = current;
  }

  if (result.length < 2) return [];
  return result;
}

function toSegments(points: readonly Point[]): Segment[] {
  const segments: Segment[] = [];
  for (let index = 1; index < points.length; index += 1) {
    segments.push([points[index - 1], points[index]]);
  }
  return segments;
}

function partCoverage(
  part: SketchTemplatePart,
  userIndex: SegmentIndex,
  tolerance: number,
): number {
  if (part.points.length === 0) return 1;
  let covered = 0;
  for (const point of part.points) {
    if (userIndex.isNear(point, tolerance)) covered += 1;
  }
  return covered / part.points.length;
}

// ── Public API ──────────────────────────────────────────────────────────────

/**
 * Absolute sketch scoring: compares the learner's normalized polylines with
 * the vector template extracted from the guide SVG.
 *
 * The result is intentionally strict:
 * - 0 stars for blank, scribbled, or largely incomplete drawings.
 * - 3 stars requires ≥90% of the guide covered, ≥85% of the ink on-guide,
 *   and every major part traced to at least 80%.
 */
export function evaluateSketch(
  rawStrokes: unknown,
  template: SketchTemplate,
  options: SketchEvaluationOptions = {},
): SketchEvaluation {
  const tolerance = options.tolerance ?? DEFAULT_TOLERANCE;
  const strokes = parseStrokes(rawStrokes)
    .map(resampleStroke)
    .filter((stroke) => stroke.length >= 2);

  const empty: SketchEvaluation = {
    stars: 0,
    score: 0,
    precision: 0,
    coverage: 0,
    f1: 0,
    majorPartCoverage: 0,
    feedback: FEEDBACK[0],
  };

  if (strokes.length === 0 || template.parts.length === 0) return empty;

  const userSegments = strokes.flatMap(toSegments);
  const userPoints = strokes.flat();
  const userLength = userSegments.reduce(
    (sum, [start, end]) => sum + distance(start, end),
    0,
  );
  if (userLength < template.length * MIN_INK_SHARE) return empty;

  const templateSegments = template.parts.flatMap((part) =>
    toSegments(part.points),
  );
  const userIndex = new SegmentIndex(userSegments, tolerance);
  const templateIndex = new SegmentIndex(templateSegments, tolerance);

  // Precision: share of the learner's ink that lies on the guide.
  let precisePoints = 0;
  for (const point of userPoints) {
    if (templateIndex.isNear(point, tolerance)) precisePoints += 1;
  }
  const precision = precisePoints / userPoints.length;

  // Coverage: share of the guide that the learner has traced.
  const totalTemplatePoints = template.parts.reduce(
    (sum, part) => sum + part.points.length,
    0,
  );
  let coveredTemplatePoints = 0;
  for (const part of template.parts) {
    for (const point of part.points) {
      if (userIndex.isNear(point, tolerance)) coveredTemplatePoints += 1;
    }
  }
  const coverage = coveredTemplatePoints / totalTemplatePoints;

  // Parts the learner must not skip entirely when aiming for 3 stars.
  const majorParts = template.parts.filter(
    (part) => part.length >= template.length * MAJOR_PART_SHARE,
  );
  const majorPartCoverage =
    majorParts.length === 0
      ? 1
      : Math.min(
          ...majorParts.map((part) => partCoverage(part, userIndex, tolerance)),
        );

  const f1 =
    precision + coverage === 0
      ? 0
      : (2 * precision * coverage) / (precision + coverage);

  let stars: SketchStars = 0;
  if (
    precision >= 0.85 &&
    coverage >= 0.9 &&
    f1 >= 0.87 &&
    majorPartCoverage >= 0.8
  ) {
    stars = 3;
  } else if (precision >= 0.7 && coverage >= 0.75 && f1 >= 0.72) {
    stars = 2;
  } else if (precision >= 0.55 && coverage >= 0.5 && f1 >= 0.52) {
    stars = 1;
  }

  return {
    stars,
    score: SCORE_BY_STARS[stars],
    precision: Number(precision.toFixed(4)),
    coverage: Number(coverage.toFixed(4)),
    f1: Number(f1.toFixed(4)),
    majorPartCoverage: Number(majorPartCoverage.toFixed(4)),
    feedback: FEEDBACK[stars],
  };
}
