#!/usr/bin/env python3
"""Generate sketch templates from the guide SVG assets.

Usage:
  python3 scripts/generate-sketch-templates.py \
      --assets "../curator/assets/sketch challenge/hewan" \
      --out src/learning/sketch-templates.ts

Templates are normalized by the SVG width (600) on both axes, so distances
stay isotropic. The Flutter client normalizes its drawing surface the same
way (x / width, y / width).
"""

from __future__ import annotations

import argparse
import math
import re
from dataclasses import dataclass
from pathlib import Path
from xml.etree import ElementTree as ET

SVG_WIDTH = 600.0
SVG_HEIGHT = 650.0
RESAMPLE_STEP = 0.01  # ~6 px on the 600 px guide
CURVE_STEPS = 18
CIRCLE_STEPS = 48

LEVEL_FILES = {
    "bebek": "bebek.svg",
    "kucing": "kucing.svg",
    "ikan": "ikan.svg",
    "kupu_kupu": "kupu kupu.svg",
    "kura_kura": "kura kura.svg",
}

NUMBER_RE = re.compile(r"[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?")
COMMAND_RE = re.compile(r"[a-zA-Z]")

Point = tuple[float, float]


@dataclass
class Part:
    points: list[Point]

    @property
    def length(self) -> float:
        return sum(
            math.dist(self.points[i - 1], self.points[i])
            for i in range(1, len(self.points))
        )


def local_name(tag: str) -> str:
    return tag.split("}")[-1]


def parse_transform(value: str | None) -> tuple[float, float]:
    """Only translations are used by the guide assets."""
    if not value:
        return 0.0, 0.0
    total_x = total_y = 0.0
    for name, args in re.findall(r"(\w+)\s*\(([^)]*)\)", value):
        nums = [float(n) for n in NUMBER_RE.findall(args)]
        if name == "translate" and nums:
            total_x += nums[0]
            total_y += nums[1] if len(nums) > 1 else 0.0
    return total_x, total_y


def tokenize_path(d: str) -> list[str]:
    return COMMAND_RE.findall(d) and [
        token for token in re.findall(r"[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+)(?:[eE][-+]?\d+)?", d)
    ]


def sample_cubic(p0: Point, p1: Point, p2: Point, p3: Point) -> list[Point]:
    out: list[Point] = []
    for i in range(1, CURVE_STEPS + 1):
        t = i / CURVE_STEPS
        mt = 1.0 - t
        x = (
            mt**3 * p0[0]
            + 3 * mt**2 * t * p1[0]
            + 3 * mt * t**2 * p2[0]
            + t**3 * p3[0]
        )
        y = (
            mt**3 * p0[1]
            + 3 * mt**2 * t * p1[1]
            + 3 * mt * t**2 * p2[1]
            + t**3 * p3[1]
        )
        out.append((x, y))
    return out


def sample_quadratic(p0: Point, p1: Point, p2: Point) -> list[Point]:
    out: list[Point] = []
    for i in range(1, CURVE_STEPS + 1):
        t = i / CURVE_STEPS
        mt = 1.0 - t
        out.append(
            (
                mt**2 * p0[0] + 2 * mt * t * p1[0] + t**2 * p2[0],
                mt**2 * p0[1] + 2 * mt * t * p1[1] + t**2 * p2[1],
            )
        )
    return out


def flatten_path(d: str) -> list[Part]:
    """Flatten an SVG path into one or more polylines (split on M)."""
    tokens = tokenize_path(d)
    parts: list[Part] = []
    current: list[Point] = []

    i = 0
    command = ""
    cursor: Point = (0.0, 0.0)
    start: Point = (0.0, 0.0)
    last_cubic_ctrl: Point | None = None
    last_quad_ctrl: Point | None = None

    def flush() -> None:
        nonlocal current
        if len(current) >= 2:
            parts.append(Part(points=current))
        current = []

    while i < len(tokens):
        token = tokens[i]
        if COMMAND_RE.fullmatch(token):
            command = token
            i += 1
            if command.upper() == "Z":
                if current:
                    current.append(start)
                    cursor = start
                flush()
                last_cubic_ctrl = last_quad_ctrl = None
                continue
        if not command:
            i += 1
            continue

        rel = command.islower()
        cmd = command.upper()

        def take(count: int) -> list[float] | None:
            nonlocal i
            if i + count > len(tokens):
                return None
            if any(COMMAND_RE.fullmatch(t) for t in tokens[i : i + count]):
                return None
            values = [float(t) for t in tokens[i : i + count]]
            i += count
            return values

        if cmd == "M":
            values = take(2)
            if values is None:
                break
            x, y = values
            if rel:
                x, y = cursor[0] + x, cursor[1] + y
            flush()
            cursor = (x, y)
            start = cursor
            current = [cursor]
            command = "l" if rel else "L"
            last_cubic_ctrl = last_quad_ctrl = None
            continue

        if cmd == "L":
            values = take(2)
            if values is None:
                break
            x, y = values
            if rel:
                x, y = cursor[0] + x, cursor[1] + y
            cursor = (x, y)
            current.append(cursor)
            last_cubic_ctrl = last_quad_ctrl = None
            continue

        if cmd == "H":
            values = take(1)
            if values is None:
                break
            x = values[0] + (cursor[0] if rel else 0.0)
            cursor = (x, cursor[1])
            current.append(cursor)
            last_cubic_ctrl = last_quad_ctrl = None
            continue

        if cmd == "V":
            values = take(1)
            if values is None:
                break
            y = values[0] + (cursor[1] if rel else 0.0)
            cursor = (cursor[0], y)
            current.append(cursor)
            last_cubic_ctrl = last_quad_ctrl = None
            continue

        if cmd in ("C", "S"):
            if cmd == "C":
                values = take(6)
                if values is None:
                    break
                c1 = (values[0], values[1])
                c2 = (values[2], values[3])
                end = (values[4], values[5])
                if rel:
                    c1 = (c1[0] + cursor[0], c1[1] + cursor[1])
                    c2 = (c2[0] + cursor[0], c2[1] + cursor[1])
                    end = (end[0] + cursor[0], end[1] + cursor[1])
            else:
                values = take(4)
                if values is None:
                    break
                c2 = (values[0], values[1])
                end = (values[2], values[3])
                if rel:
                    c2 = (c2[0] + cursor[0], c2[1] + cursor[1])
                    end = (end[0] + cursor[0], end[1] + cursor[1])
                c1 = (
                    (2 * cursor[0] - last_cubic_ctrl[0], 2 * cursor[1] - last_cubic_ctrl[1])
                    if last_cubic_ctrl
                    else cursor
                )
            current.extend(sample_cubic(cursor, c1, c2, end))
            cursor = end
            last_cubic_ctrl = c2
            last_quad_ctrl = None
            continue

        if cmd in ("Q", "T"):
            if cmd == "Q":
                values = take(4)
                if values is None:
                    break
                c1 = (values[0], values[1])
                end = (values[2], values[3])
                if rel:
                    c1 = (c1[0] + cursor[0], c1[1] + cursor[1])
                    end = (end[0] + cursor[0], end[1] + cursor[1])
            else:
                values = take(2)
                if values is None:
                    break
                end = (values[0], values[1])
                if rel:
                    end = (end[0] + cursor[0], end[1] + cursor[1])
                c1 = (
                    (2 * cursor[0] - last_quad_ctrl[0], 2 * cursor[1] - last_quad_ctrl[1])
                    if last_quad_ctrl
                    else cursor
                )
            current.extend(sample_quadratic(cursor, c1, end))
            cursor = end
            last_quad_ctrl = c1
            last_cubic_ctrl = None
            continue

        i += 1

    flush()
    return parts


def circle_part(cx: float, cy: float, r: float) -> Part:
    points = [
        (
            cx + r * math.cos(2 * math.pi * i / CIRCLE_STEPS),
            cy + r * math.sin(2 * math.pi * i / CIRCLE_STEPS),
        )
        for i in range(CIRCLE_STEPS + 1)
    ]
    return Part(points=points)


def resample(points: list[Point], step: float) -> list[Point]:
    if len(points) < 2:
        return []
    total = sum(math.dist(points[i - 1], points[i]) for i in range(1, len(points)))
    if total <= 0:
        return []
    count = max(2, int(round(total / step)) + 1)
    out = [points[0]]
    target = total / (count - 1)
    acc = 0.0
    prev = points[0]
    idx = 1
    while idx < len(points) and len(out) < count:
        cur = points[idx]
        seg = math.dist(prev, cur)
        if seg <= 0:
            idx += 1
            continue
        while acc + seg >= target and len(out) < count:
            ratio = (target - acc) / seg
            point = (prev[0] + (cur[0] - prev[0]) * ratio, prev[1] + (cur[1] - prev[1]) * ratio)
            out.append(point)
            target += total / (count - 1)
        acc += seg
        prev = cur
        idx += 1
    if len(out) >= 2 and math.dist(out[-1], points[-1]) > 1e-6:
        out[-1] = points[-1]
    return out


def extract_parts(svg_path: Path) -> list[Part]:
    tree = ET.parse(svg_path)
    root = tree.getroot()
    parents = {child: parent for parent in root.iter() for child in parent}
    parts: list[Part] = []

    for element in root.iter():
        tag = local_name(element.tag)
        if tag not in ("path", "circle"):
            continue

        # Effective fill/stroke, inherited from ancestors.
        fill = None
        stroke = None
        transform_x = transform_y = 0.0
        node = element
        while node is not None:
            if fill is None and "fill" in node.attrib:
                fill = node.attrib["fill"]
            if stroke is None and "stroke" in node.attrib:
                stroke = node.attrib["stroke"]
            tx, ty = parse_transform(node.attrib.get("transform"))
            transform_x += tx
            transform_y += ty
            node = parents.get(node)

        if fill not in (None, "none") or stroke is None:
            continue

        if tag == "path":
            raw_parts = flatten_path(element.attrib.get("d", ""))
        else:
            raw_parts = [
                circle_part(
                    float(element.attrib.get("cx", 0)),
                    float(element.attrib.get("cy", 0)),
                    float(element.attrib.get("r", 0)),
                )
            ]

        for raw in raw_parts:
            moved = [(x + transform_x, y + transform_y) for x, y in raw.points]
            normalized = [(x / SVG_WIDTH, y / SVG_WIDTH) for x, y in moved]
            sampled = resample(normalized, RESAMPLE_STEP)
            if len(sampled) >= 3:
                parts.append(Part(points=sampled))

    # Drop tiny decorative fragments shorter than 0.02 (12 px).
    return [part for part in parts if part.length >= 0.02]


def fmt(value: float) -> str:
    text = f"{value:.4f}".rstrip("0").rstrip(".")
    return text or "0"


def to_typescript(level_id: str, parts: list[Part]) -> str:
    lines = [f"  {level_id}: {{", f"    id: '{level_id}',", "    parts: ["]
    for part in parts:
        points = ", ".join(f"[{fmt(x)}, {fmt(y)}]" for x, y in part.points)
        lines.append("      {")
        lines.append(f"        length: {fmt(part.length)},")
        lines.append(f"        points: [{points}],")
        lines.append("      },")
    lines.append("    ],")
    total = sum(part.length for part in parts)
    lines.append(f"    length: {fmt(total)},")
    lines.append("  },")
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--assets",
        default="../curator/assets/sketch challenge/hewan",
        help="Directory containing the guide SVG files",
    )
    parser.add_argument(
        "--out",
        default="src/learning/sketch-templates.ts",
        help="Output TypeScript file",
    )
    args = parser.parse_args()

    assets = Path(args.assets)
    entries = []
    for level_id, filename in LEVEL_FILES.items():
        svg = assets / filename
        if not svg.exists():
            raise SystemExit(f"Missing guide asset: {svg}")
        parts = extract_parts(svg)
        entries.append(to_typescript(level_id, parts))
        print(
            f"{level_id}: {len(parts)} parts, "
            f"{sum(len(p.points) for p in parts)} points"
        )

    output = f"""// AUTO-GENERATED by scripts/generate-sketch-templates.py — do not edit manually.
//
// Guide templates extracted from the dashed tracing SVGs (viewBox 600 × 650).
// Coordinates are normalized by the guide width (600) on both axes so that
// distances remain isotropic, matching the Flutter client.

export interface SketchTemplatePart {{
  readonly points: ReadonlyArray<readonly [number, number]>;
  readonly length: number;
}}

export interface SketchTemplate {{
  readonly id: string;
  readonly parts: ReadonlyArray<SketchTemplatePart>;
  /** Total polyline length in normalized units (1 unit = 600 design px). */
  readonly length: number;
}}

export const SKETCH_TEMPLATES: Readonly<Record<string, SketchTemplate>> = {{
{chr(10).join(entries)}
}};

export function getSketchTemplate(levelId: string): SketchTemplate | null {{
  return SKETCH_TEMPLATES[levelId] ?? null;
}}
"""

    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(output, encoding="utf-8")
    print(f"Wrote {out} ({out.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
