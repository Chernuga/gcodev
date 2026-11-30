/**
 * Generates samples/demo.gcode: a 40x40x4.8 mm plate with a central hole,
 * three perimeters, sparse infill and three solid top/bottom layers, written
 * with PrusaSlicer-style structure comments.
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outFile = join(here, '..', 'samples', 'demo.gcode');

const SIZE = 40;
const CENTRE = SIZE / 2;
const HOLE_R = 6;
const LAYERS = 24;
const LAYER_H = 0.2;
const SOLID_BOTTOM = 3;
const SOLID_TOP = 3;
const WALL_COUNT = 3;
const WALL_W = 0.45;

const lines = [];
let e = 0;
let px = 0;
let py = 0;

function travel(x, y) {
  lines.push(`G0 X${x.toFixed(3)} Y${y.toFixed(3)}`);
  px = x;
  py = y;
}

function draw(x, y) {
  const d = Math.hypot(x - px, y - py);
  if (d < 0.0005) return;
  e += d * 0.037;
  lines.push(`G1 X${x.toFixed(3)} Y${y.toFixed(3)} E${e.toFixed(5)}`);
  px = x;
  py = y;
}

function circle(radius, comment, clockwise = false) {
  lines.push(comment);
  const steps = 64;
  const start = clockwise ? 0 : 0;
  const p0x = CENTRE + Math.cos(start) * radius;
  const p0y = CENTRE + Math.sin(start) * radius;
  travel(p0x, p0y);
  for (let i = 1; i <= steps; i++) {
    const a = (clockwise ? -1 : 1) * (i / steps) * Math.PI * 2;
    draw(CENTRE + Math.cos(a) * radius, CENTRE + Math.sin(a) * radius);
  }
}

function square(inset, comment) {
  lines.push(comment);
  const a = inset;
  const b = SIZE - inset;
  travel(a, a);
  draw(b, a);
  draw(b, b);
  draw(a, b);
  draw(a, a);
}

function clip(y, x0, x1) {
  const dy = y - CENTRE;
  if (Math.abs(dy) >= HOLE_R) return [[x0, x1]];
  const half = Math.sqrt(HOLE_R * HOLE_R - dy * dy);
  const left = CENTRE - half;
  const right = CENTRE + half;
  const spans = [];
  if (x0 < left) spans.push([x0, Math.min(left, x1)]);
  if (x1 > right) spans.push([Math.max(right, x0), x1]);
  return spans.filter(([s, t]) => t - s > 0.4);
}

function fill(spacing, comment, alternate) {
  lines.push(comment);
  const inset = WALL_COUNT * WALL_W + 0.4;
  const lo = inset;
  const hi = SIZE - inset;
  let row = 0;
  for (let y = lo; y <= hi; y += spacing) {
    const spans = clip(y, lo, hi);
    for (const [a, b] of spans) {
      const flip = alternate && row % 2 === 1;
      if (flip) { travel(b, y); draw(a, y); } else { travel(a, y); draw(b, y); }
    }
    row++;
  }
}

lines.push('; demo.gcode - generated for the G-code visualiser');
lines.push('; slicer: PrusaSlicer (structure comments)');
lines.push(`;TIME:${Math.round(LAYERS * 96)}`);
lines.push(`;Filament used: 3.12m`);
lines.push(`;LAYER HEIGHT: ${LAYER_H}`);
lines.push(`;TOTAL LAYER NUMBER: ${LAYERS}`);
lines.push(`;MAX_Z_HEIGHT: ${(LAYERS * LAYER_H).toFixed(2)}`);
lines.push('G90');
lines.push('M82');
lines.push('G21');
lines.push('G1 Z0.200 F720');

for (let layer = 0; layer < LAYERS; layer++) {
  const z = (LAYER_H * (layer + 1)).toFixed(3);
  lines.push(`;LAYER:${layer}`);
  lines.push(`G1 Z${z} F720`);

  for (let w = 0; w < WALL_COUNT; w++) {
    square(w * WALL_W, w === 0 ? ';TYPE:External perimeter' : ';TYPE:Perimeter');
  }
  circle(HOLE_R, ';TYPE:External perimeter', true);
  circle(HOLE_R + WALL_W, ';TYPE:Perimeter', true);

  const solid = layer < SOLID_BOTTOM || layer >= LAYERS - SOLID_TOP;
  if (solid) {
    fill(WALL_W, ';TYPE:Solid infill', true);
  } else {
    fill(4.0, ';TYPE:Internal infill', true);
  }
}

lines.push('M104 S0');
lines.push('M140 S0');
lines.push('M84');

mkdirSync(dirname(outFile), { recursive: true });
writeFileSync(outFile, lines.join('\n'), 'utf8');
console.log(`wrote ${outFile} (${lines.length} lines)`);
