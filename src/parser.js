/**
 * G-code structure parser.
 *
 * Every extruding move is classified as one of:
 *   outer  - outer / external perimeter (the wall you see from the outside)
 *   inner  - inner perimeter, or a wall facing an internal void
 *   top    - top solid surface
 *   bottom - bottom solid surface
 *   infill - sparse infill, internal solid infill, gap fill
 *   travel - non-extruding move
 *
 * The primary signal is the slicer's own "type"/"feature" comment, which is
 * present in PrusaSlicer, OrcaSlicer, Bambu Studio, Cura, SuperSlicer and
 * Simplify3D output. Slicers that only say "solid infill" or "skin" do not say
 * whether that solid run is a top or a bottom surface, so that decision is made
 * geometrically from the neighbouring layers.
 */

export const CATEGORIES = ['outer', 'inner', 'top', 'bottom', 'infill', 'travel'];

export const HINT = {
  AUTO: 0, // nothing told us -> resolve geometrically
  OUTER: 1, // a wall; the label is a hint, the category comes from topology
  INNER: 2, // a wall; same
  TOP: 3,
  BOTTOM: 4,
  SOLID: 5, // "solid infill" / "skin": top or bottom, decided by neighbours
  INFILL: 6,
  SKIP: 7, // support / skirt / brim / prime tower: not part of the model
};

const HINT_TO_CATEGORY = {
  [HINT.TOP]: 'top',
  [HINT.BOTTOM]: 'bottom',
  [HINT.INFILL]: 'infill',
};

/* ------------------------------------------------------------------ *
 * Comment classification
 * ------------------------------------------------------------------ */

const TYPE_TABLE = new Map();

function def(hint, names) {
  for (const name of names) TYPE_TABLE.set(name, hint);
}

// All slicer wall labels are kept, but only as evidence that a segment IS a wall.
// WALL-OUTER and WALL-INNER both mean "perimeter"; outer vs inner is decided later
// by topology, so a thick multi-perimeter wall counts as one outer wall.
def(HINT.OUTER, [
  'WALL OUTER', 'OUTER WALL', 'OUTER PERIMETER', 'EXTERNAL PERIMETER',
  'EXTERNAL WALL', 'WALL EXTERNAL', 'PERIMETER OUTER', 'OVERHANG WALL',
  'OUTER', 'EXTERNAL',
]);

def(HINT.INNER, [
  'WALL INNER', 'INNER WALL', 'INNER PERIMETER', 'INTERNAL PERIMETER',
  'PERIMETER INNER', 'PERIMETER', 'BOTTOM PERIMETER', 'TOP PERIMETER',
  'OVERHANG PERIMETER', 'THIN WALL', 'WALL', 'INTERNAL WALL', 'INNER',
]);

def(HINT.TOP, [
  'TOP SURFACE', 'TOP SOLID INFILL', 'TOP SOLID LAYER', 'TOP SOLID FILL',
  'TOP FILL', 'TOP SKIN', 'TOP LAYER', 'UPPER SURFACE', 'BRIDGE',
  'BRIDGE INFILL', 'IRONING', 'TOP',
]);

def(HINT.BOTTOM, [
  'BOTTOM SURFACE', 'BOTTOM SOLID INFILL', 'BOTTOM SOLID LAYER',
  'BOTTOM SOLID FILL', 'BOTTOM FILL', 'BOTTOM SKIN', 'BOTTOM LAYER',
  'LOWER SURFACE', 'FIRST LAYER', 'BOTTOM',
]);

def(HINT.SOLID, [
  'SOLID INFILL', 'INTERNAL SOLID INFILL', 'SOLID LAYER', 'SOLID FILL',
  'INTERNAL SOLID LAYER', 'SKIN', 'SOLID', 'SOLID SURFACE',
]);

def(HINT.INFILL, [
  'INFILL', 'FILL', 'SPARSE INFILL', 'INTERNAL INFILL', 'INFILL SPARSE',
  'SPARSE LAYER', 'GAP FILL', 'GAP INFILL', 'SPARSE',
]);

def(HINT.SKIP, [
  'SUPPORT', 'SUPPORT MATERIAL', 'SUPPORT INTERFACE', 'SUPPORT MATERIAL INTERFACE',
  'SKIRT', 'BRIM', 'RAFT', 'PRIME TOWER', 'PURGE TOWER', 'WIPE TOWER',
  'TOWER', 'SKIRT BRIM', 'MODEL',
]);

/** Normalise a "type" payload: WALL-OUTER -> WALL OUTER, extra spaces dropped. */
function normaliseType(value) {
  return value.replace(/[^A-Z0-9]+/g, ' ').trim();
}

const TYPE_RE = /^\s*(?:TYPE|FEATURE)\s*:?\s*(.+)$/;
const TYPE_GATE = /TYPE|FEATURE/;

// Fallback keyword rules for comments that do not use a TYPE:/FEATURE: prefix.
// Order matters: top/bottom before solid, solid before generic infill.
const KEYWORD_RULES = [
  [/\bTOP\b[\s\S]{0,24}\b(SURFACE|SOLID|INFILL|FILL|LAYER|SKIN)\b/, HINT.TOP],
  [/\bBOTTOM\b[\s\S]{0,24}\b(SURFACE|SOLID|INFILL|FILL|LAYER|SKIN)\b/, HINT.BOTTOM],
  [/\b(EXTERNAL|OUTER)\b[\s\S]{0,24}\b(PERIMETER|WALL)\b|\bWALL[\s_-]?OUTER\b/, HINT.OUTER],
  [/\b(INNER|INTERNAL)\b[\s\S]{0,24}\b(PERIMETER|WALL)\b|\bWALL[\s_-]?INNER\b/, HINT.INNER],
  [/\bSOLID\b[\s\S]{0,24}\b(INFILL|LAYER|FILL)\b|\bSKIN\b/, HINT.SOLID],
  [/\bPERIMETER\b|\bWALL\b/, HINT.INNER],
  [/\b(SPARSE\s+)?INFILL\b|\bFILL\b/, HINT.INFILL],
  [/\b(SUPPORT|SKIRT|BRIM|RAFT|TOWER)\b/, HINT.SKIP],
  [/\bBRIDGE\b/, HINT.TOP],
];

const KEYWORD_GATE = /TOP|BOTTOM|WALL|PERIMETER|INFILL|FILL|SOLID|SKIN|SUPPORT|BRIDGE|TOWER/;

/**
 * Classify one comment (text after the ';').
 * Returns a HINT or null when the comment carries no structural meaning.
 */
export function classifyComment(commentText) {
  const c = commentText.trim().toUpperCase();
  if (!c) return null;

  if (TYPE_GATE.test(c)) {
    const m = TYPE_RE.exec(c);
    if (m) {
      const key = normaliseType(m[1]);
      if (key === 'CUSTOM') return null; // "keep doing what you were doing"
      const hit = TYPE_TABLE.get(key);
      if (hit !== undefined) return hit;
      // Unknown payload: fall through to the keyword rules.
    }
  }

  if (KEYWORD_GATE.test(c)) {
    for (let i = 0; i < KEYWORD_RULES.length; i++) {
      if (KEYWORD_RULES[i][0].test(c)) return KEYWORD_RULES[i][1];
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Growable typed buffers
 * ------------------------------------------------------------------ */

class NumBuf {
  constructor(Type, capacity) {
    this.Type = Type;
    this.a = new Type(capacity);
    this.n = 0;
  }

  push(v) {
    if (this.n === this.a.length) {
      const next = new this.Type(this.a.length * 2);
      next.set(this.a);
      this.a = next;
    }
    this.a[this.n++] = v;
  }

  push6(a, b, c, d, e, f) {
    if (this.n + 6 > this.a.length) {
      let cap = this.a.length * 2;
      while (cap < this.n + 6) cap *= 2;
      const next = new this.Type(cap);
      next.set(this.a);
      this.a = next;
    }
    const t = this.a;
    const i = this.n;
    t[i] = a; t[i + 1] = b; t[i + 2] = c;
    t[i + 3] = d; t[i + 4] = e; t[i + 5] = f;
    this.n = i + 6;
  }

  view() {
    return this.a.subarray(0, this.n);
  }
}

/* ------------------------------------------------------------------ *
 * Number scanning
 * ------------------------------------------------------------------ */

/**
 * Read a signed decimal from `s` starting at `p`, without allocating.
 * Returns { v, i, ok }; `i` only moves forward when a digit was consumed.
 */
function readNumber(s, p, end) {
  let i = p;
  let sign = 1;
  if (i < end) {
    const c = s.charCodeAt(i);
    if (c === 45) { sign = -1; i++; } else if (c === 43) { i++; }
  }
  let int = 0;
  let seen = false;
  while (i < end) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) { int = int * 10 + (c - 48); seen = true; i++; } else break;
  }
  let frac = 0;
  let div = 1;
  if (i < end && s.charCodeAt(i) === 46) {
    i++;
    while (i < end) {
      const c = s.charCodeAt(i);
      if (c >= 48 && c <= 57) { frac = frac * 10 + (c - 48); div *= 10; seen = true; i++; } else break;
    }
  }
  if (!seen) return { v: 0, i: p, ok: false };
  return { v: sign * (int + frac / div), i, ok: true };
}

/* ------------------------------------------------------------------ *
 * Arc expansion
 * ------------------------------------------------------------------ */

function arcSweep(sx, sy, ex, ey, cx, cy, clockwise) {
  const a0 = Math.atan2(sy - cy, sx - cx);
  const a1 = Math.atan2(ey - cy, ex - cx);
  let sweep = a1 - a0;
  if (clockwise) { while (sweep >= 0) sweep -= Math.PI * 2; }
  else { while (sweep <= 0) sweep += Math.PI * 2; }
  return Math.abs(sweep);
}

function arcCentre(sx, sy, ex, ey, i, j, r, clockwise) {
  // I/J give the centre directly as an offset from the start point.
  if (i !== 0 || j !== 0) return { x: sx + i, y: sy + j };
  if (r == null || r === 0) return null;

  const dx = ex - sx;
  const dy = ey - sy;
  const d = Math.sqrt(dx * dx + dy * dy);
  if (d === 0) return null;

  const radius = Math.abs(r);
  if (d > 2 * radius) return null;

  const h = Math.sqrt(Math.max(0, radius * radius - (d / 2) * (d / 2)));
  const mx = (sx + ex) / 2;
  const my = (sy + ey) / 2;
  const nx = -dy / d;
  const ny = dx / d;

  // Two candidate centres; positive R selects the minor arc, negative the major.
  const candidates = [
    { x: mx + nx * h, y: my + ny * h },
    { x: mx - nx * h, y: my - ny * h },
  ];
  const wantMinor = r > 0;
  for (const c of candidates) {
    const sweep = arcSweep(sx, sy, ex, ey, c.x, c.y, clockwise);
    if ((sweep <= Math.PI) === wantMinor) return c;
  }
  return candidates[0];
}

function arcPoints(sx, sy, sz, ex, ey, ez, cx, cy, clockwise) {
  const r = Math.hypot(sx - cx, sy - cy);
  if (r < 1e-4) return null;
  const a0 = Math.atan2(sy - cy, sx - cx);
  const a1 = Math.atan2(ey - cy, ex - cx);
  let sweep = a1 - a0;
  if (clockwise) { if (sweep >= 0) sweep -= Math.PI * 2; }
  else if (sweep <= 0) sweep += Math.PI * 2;

  const steps = Math.min(96, Math.max(4, Math.ceil(Math.abs(sweep) / (Math.PI / 24))));
  const pts = new Array(steps + 1);
  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const a = a0 + sweep * t;
    pts[k] = {
      x: cx + Math.cos(a) * r,
      y: cy + Math.sin(a) * r,
      z: sz + (ez - sz) * t,
    };
  }
  return pts;
}

/* ------------------------------------------------------------------ *
 * Layer occupancy grid (used for top/bottom + wall inference)
 * ------------------------------------------------------------------ */

const GRID_CELL = 0.5; // mm
const GRID_PAD = 4; // cells of padding around the layer bounds

// Neighbour tests. Coverage is measured against *fill* only (wall material above
// a surface is a feature standing on it, not a layer covering it), on a coarse
// 2 mm grid so sparse infill above still registers.
const COARSE_BLOCK = 4; // grid cells per coarse cell (4 * 0.5 mm = 2 mm)
const COVERAGE_SAMPLES = 9;
const COVERAGE_THRESHOLD = 0.5;

function buildGrid(layer, wallMask) {
  const coords = layer.coords.a;
  const n = layer.coords.n;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

  for (let i = 0; i < n; i += 6) {
    const x1 = coords[i], y1 = coords[i + 1];
    const x2 = coords[i + 3], y2 = coords[i + 4];
    if (x1 < minX) minX = x1;
    if (x1 > maxX) maxX = x1;
    if (y1 < minY) minY = y1;
    if (y1 > maxY) maxY = y1;
    if (x2 < minX) minX = x2;
    if (x2 > maxX) maxX = x2;
    if (y2 < minY) minY = y2;
    if (y2 > maxY) maxY = y2;
  }
  if (!isFinite(minX)) return null;

  const cell = GRID_CELL;
  const x0 = minX - GRID_PAD * cell;
  const y0 = minY - GRID_PAD * cell;
  const w = Math.max(1, Math.ceil((maxX - minX) / cell) + GRID_PAD * 2 + 1);
  const h = Math.max(1, Math.ceil((maxY - minY) / cell) + GRID_PAD * 2 + 1);
  const material = new Uint8Array(w * h);
  const wall = wallMask ? new Uint8Array(w * h) : null;
  const fill = new Uint8Array(w * h);
  const fillW = Math.ceil(w / COARSE_BLOCK);
  const fillH = Math.ceil(h / COARSE_BLOCK);
  const fillCoarse = new Uint8Array(fillW * fillH);
  const step = cell * 0.5;

  for (let i = 0, k = 0; i < n; i += 6, k++) {
    const x1 = coords[i], y1 = coords[i + 1];
    const dx = coords[i + 3] - x1;
    const dy = coords[i + 4] - y1;
    const len = Math.sqrt(dx * dx + dy * dy);
    const steps = len < step ? 1 : Math.ceil(len / step);
    const isWallSegment = wallMask !== null && wallMask[k] === 1;
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const gx = ((x1 + dx * t - x0) / cell) | 0;
      const gy = ((y1 + dy * t - y0) / cell) | 0;
      if (gx >= 0 && gx < w && gy >= 0 && gy < h) {
        const index = gy * w + gx;
        material[index] = 1;
        if (isWallSegment) {
          wall[index] = 1;
        } else {
          fill[index] = 1;
          fillCoarse[((gy / COARSE_BLOCK) | 0) * fillW + ((gx / COARSE_BLOCK) | 0)] = 1;
        }
      }
    }
  }

  return { material, wall, fill, fillW, fillH, fillCoarse, w, h, x0, y0, cell };
}

/** 3x3 dilation: closes sub-cell gaps so a wall band reads as one solid strip. */
function dilate(mask, w, h) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!mask[row + x]) continue;
      const yLo = y > 0 ? y - 1 : 0;
      const yHi = y < h - 1 ? y + 1 : h - 1;
      const xLo = x > 0 ? x - 1 : 0;
      const xHi = x < w - 1 ? x + 1 : w - 1;
      for (let yy = yLo; yy <= yHi; yy++) {
        const r = yy * w;
        for (let xx = xLo; xx <= xHi; xx++) out[r + xx] = 1;
      }
    }
  }
  return out;
}

/**
 * Wall cells reachable from *outside* air without leaving wall material.
 *
 * Outside air is the empty space reachable from the grid border; the void inside
 * a hole is enclosed by material and is never reached. So the perimeters forming
 * the part's outline are outer — the whole thick band, because the fill walks
 * through it — while walls facing a hole are inner.
 */
function outerWallCells(grid) {
  const { material, wall, w, h } = grid;
  if (!wall) return null;

  const solid = dilate(material, w, h);
  const wallDilated = dilate(wall, w, h);
  const size = w * h;

  // Flood the outside air from the border; hole voids stay unreached.
  const outsideAir = new Uint8Array(size);
  const queue = [];
  const seedAir = (index) => {
    if (index >= 0 && index < size && !solid[index] && !outsideAir[index]) {
      outsideAir[index] = 1;
      queue.push(index);
    }
  };
  for (let x = 0; x < w; x++) { seedAir(x); seedAir((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seedAir(y * w); seedAir(y * w + w - 1); }
  for (let qi = 0; qi < queue.length; qi++) {
    const index = queue[qi];
    const x = index % w;
    const y = (index / w) | 0;
    if (x > 0) seedAir(index - 1);
    if (x < w - 1) seedAir(index + 1);
    if (y > 0) seedAir(index - w);
    if (y < h - 1) seedAir(index + w);
  }

  const seen = new Uint8Array(size);
  const stack = [];

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const index = row + x;
      if (!wallDilated[index] || seen[index]) continue;

      let touchesOutside = false;
      const yLo = y > 0 ? y - 1 : 0;
      const yHi = y < h - 1 ? y + 1 : h - 1;
      const xLo = x > 0 ? x - 1 : 0;
      const xHi = x < w - 1 ? x + 1 : w - 1;
      for (let yy = yLo; yy <= yHi && !touchesOutside; yy++) {
        const r = yy * w;
        for (let xx = xLo; xx <= xHi; xx++) {
          if (outsideAir[r + xx]) { touchesOutside = true; break; }
        }
      }
      if (touchesOutside) { seen[index] = 1; stack.push(index); }
    }
  }

  // The flood fill walks through the whole wall band, so every perimeter of a
  // thick outer wall counts as outer.
  while (stack.length > 0) {
    const index = stack.pop();
    const x = index % w;
    const y = (index / w) | 0;
    const yLo = y > 0 ? y - 1 : 0;
    const yHi = y < h - 1 ? y + 1 : h - 1;
    const xLo = x > 0 ? x - 1 : 0;
    const xHi = x < w - 1 ? x + 1 : w - 1;
    for (let yy = yLo; yy <= yHi; yy++) {
      const r = yy * w;
      for (let xx = xLo; xx <= xHi; xx++) {
        const j = r + xx;
        if (wallDilated[j] && !seen[j]) { seen[j] = 1; stack.push(j); }
      }
    }
  }

  return seen;
}

/**
 * Fraction of a segment with fill material in the neighbouring layer.
 *
 * This has to be a ratio, not a yes/no probe. A thin wall standing on top of a
 * surface (an arm, a rib, a boss) would otherwise mark the whole surface below
 * it as "covered", which is how a part whose top is mostly open air ends up
 * with no top surface at all.
 */
/** Is there fill material within roughly one coarse cell of this point? */
function coarseFilled(grid, x, y) {
  if (!grid) return false;
  const cx = ((x - grid.x0) / (grid.cell * COARSE_BLOCK)) | 0;
  const cy = ((y - grid.y0) / (grid.cell * COARSE_BLOCK)) | 0;
  const { fillCoarse, fillW, fillH } = grid;
  const xLo = Math.max(0, cx - 1), xHi = Math.min(fillW - 1, cx + 1);
  const yLo = Math.max(0, cy - 1), yHi = Math.min(fillH - 1, cy + 1);
  for (let gy = yLo; gy <= yHi; gy++) {
    const row = gy * fillW;
    for (let gx = xLo; gx <= xHi; gx++) {
      if (fillCoarse[row + gx]) return true;
    }
  }
  return false;
}

function neighbourCoverage(grid, x1, y1, x2, y2) {
  if (!grid) return 0;
  let hits = 0;
  for (let i = 0; i < COVERAGE_SAMPLES; i++) {
    const t = (i + 0.5) / COVERAGE_SAMPLES;
    if (coarseFilled(grid, x1 + (x2 - x1) * t, y1 + (y2 - y1) * t)) hits++;
  }
  return hits / COVERAGE_SAMPLES;
}

/* ------------------------------------------------------------------ *
 * Header / footer metadata
 * ------------------------------------------------------------------ */

function parseClock(text) {
  // "1h 23m 45s", "1H 23M", "83M 20S"
  const h = /(\d+)\s*H/.exec(text);
  const m = /(\d+)\s*M(?!M)/.exec(text);
  const s = /(\d+)\s*S/.exec(text);
  if (h || m || s) {
    return (h ? +h[1] * 3600 : 0) + (m ? +m[1] * 60 : 0) + (s ? +s[1] : 0);
  }
  return null;
}

function readMeta(c, meta) {
  // c is the upper-cased comment text, without the leading ';'
  if (meta.hasTime === false) {
    if (c.startsWith('MODEL PRINTING TIME:') || c.startsWith('ESTIMATED PRINTING TIME')) {
      const clock = parseClock(c);
      if (clock !== null) { meta.time = clock; meta.hasTime = true; }
      return;
    }
    if (c.startsWith('TOTAL ESTIMATED TIME:') || c.startsWith('PRINT TIME:')) {
      const clock = parseClock(c);
      if (clock !== null) { meta.time = clock; meta.hasTime = true; }
      return;
    }
    if (c.startsWith('TIME:')) {
      const v = parseFloat(c.slice(5));
      if (!Number.isNaN(v)) { meta.time = v; meta.hasTime = true; }
      return;
    }
  }

  if (!meta.hasFilament) {
    let mm = null;
    if (c.startsWith('TOTAL FILAMENT LENGTH [MM]')) {
      mm = parseFloat(c.split(':').pop());
    } else if (c.startsWith('FILAMENT USED [MM]')) {
      mm = parseFloat(c.split('=').pop());
    } else if (c.startsWith('FILAMENT USED:')) {
      const v = c.slice(14).trim();
      mm = v.endsWith('M') ? parseFloat(v) * 1000 : parseFloat(v);
    }
    if (mm !== null && !Number.isNaN(mm)) { meta.filament = mm / 1000; meta.hasFilament = true; }
  }

  if (!meta.hasWeight) {
    const m = /TOTAL FILAMENT WEIGHT \[G\]\s*[:=]\s*([\d.]+)/.exec(c);
    if (m) { meta.weight = parseFloat(m[1]); meta.hasWeight = true; }
  }

  if (!meta.hasLayerHeight) {
    const m = /(?:^LAYER HEIGHT:|^;\s*LAYER HEIGHT)\s*([\d.]+)/.exec(c);
    if (m) { meta.layerHeight = parseFloat(m[1]); meta.hasLayerHeight = true; }
  }

  if (!meta.hasLayers) {
    const m = /TOTAL LAYER NUMBER:\s*(\d+)/.exec(c);
    if (m) { meta.layers = parseInt(m[1], 10); meta.hasLayers = true; }
  }

  const z = /MAX_Z_HEIGHT:\s*([\d.]+)/.exec(c);
  if (z) meta.maxZ = parseFloat(z[1]);
}

/* ------------------------------------------------------------------ *
 * Stage 1: syntax recognition
 * ------------------------------------------------------------------ */

const SLICER_SIGNATURES = [
  { id: 'prusaslicer', name: 'PrusaSlicer', dialect: 'TYPE:', re: /PRUSASLICER/ },
  { id: 'superslicer', name: 'SuperSlicer', dialect: 'TYPE:', re: /SUPERSLICER/ },
  { id: 'orcaslicer', name: 'OrcaSlicer', dialect: 'FEATURE:', re: /ORCASLICER/ },
  { id: 'bambu', name: 'Bambu Studio', dialect: 'FEATURE:', re: /BAMBU\s*STUDIO|BAMBLAB|BAMBU/ },
  { id: 'cura', name: 'Cura', dialect: 'TYPE:', re: /CURA|ULTIGCODE/ },
  { id: 'simplify3d', name: 'Simplify3D', dialect: 'feature', re: /SIMPLIFY3D/ },
  { id: 'kisslicer', name: 'KISSlicer', dialect: 'TYPE:', re: /KISSLICER/ },
];

/**
 * Work out which slicer wrote this file, and therefore which comment vocabulary
 * to expect. Header evidence wins; otherwise the comment vocabulary is sniffed.
 */
export function detectSlicer(text) {
  const head = text.slice(0, 30000).toUpperCase();

  for (const signature of SLICER_SIGNATURES) {
    if (signature.re.test(head)) {
      return { id: signature.id, name: signature.name, dialect: signature.dialect, source: 'header' };
    }
  }
  if (/;\s*FEATURE\s*:/.test(head)) {
    return { id: 'unknown', name: 'Unknown (FEATURE: comments)', dialect: 'FEATURE:', source: 'comments' };
  }
  if (/;TYPE:/.test(head)) {
    return { id: 'unknown', name: 'Unknown (TYPE: comments)', dialect: 'TYPE:', source: 'comments' };
  }
  if (/\bFEATURE\s+(OUTER|INNER|SOLID|SPARSE|PERIMETER)/.test(head)) {
    return { id: 'unknown', name: 'Unknown (feature comments)', dialect: 'feature', source: 'comments' };
  }
  return { id: 'unknown', name: 'No structure comments', dialect: 'none', source: 'none' };
}

/** Per-layer wall membership: comment-labelled walls plus loops inferred from geometry. */
function wallMaskFor(layer) {
  if (layer._wallMask !== undefined) return layer._wallMask;

  const hints = layer.hints.a;
  const count = layer.hints.n;
  const loopOf = loopMapFor(layer);

  let mask = null;
  for (let k = 0; k < count; k++) {
    const h = hints[k];
    const isWall = h === HINT.OUTER || h === HINT.INNER ||
      (h === HINT.AUTO && loopOf !== null && loopOf[k] !== 0xffff);
    if (isWall) {
      if (mask === null) mask = new Uint8Array(count);
      mask[k] = 1;
    }
  }

  layer._wallMask = mask;
  return mask;
}

function loopMapFor(layer) {
  if (layer._loopOf !== undefined) return layer._loopOf;

  const count = layer.hints.n;
  let map = null;
  if (layer.loops.length > 0) {
    map = new Uint16Array(count).fill(0xffff);
    for (let i = 0; i < layer.loops.length; i++) {
      const loop = layer.loops[i];
      for (let s = loop.start; s < loop.end && s < count; s++) map[s] = i;
    }
  }

  layer._loopOf = map;
  return map;
}

const CATEGORY_INDEX = { outer: 0, inner: 1, top: 2, bottom: 3, infill: 4 };

/* ------------------------------------------------------------------ *
 * Main entry point
 * ------------------------------------------------------------------ */

/**
 * @param {string} text raw G-code
 * @param {{ onProgress?: (fraction:number)=>void, yieldEvery?: number }} [options]
 * @returns {Promise<{segments: Record<string, Float32Array>, stats: object}>}
 */
export async function parseGCode(text, options = {}) {
  const { onProgress = null, yieldEvery = 25000, debug = false, collect = false, wallMode = 'merged' } = options;
  const started = Date.now();

  const lines = text.split('\n');
  const total = lines.length;

  const slicer = detectSlicer(text);
  const resolution = { comment: 0, geometry: 0, topology: 0, loop: 0 };
  const source = { firstLayerLine: -1, lastExtrusionLine: -1, headExtras: [] };
  let pendingLayerMark = -1;
  let lastZMove = null;

  /** @type {Array<{z:number, coords:NumBuf, hints:NumBuf, ambiguous:boolean}>} */
  const layers = [];
  let layer = null;

  let hint = HINT.AUTO;
  let cx = 0, cy = 0, cz = 0, ce = 0;
  let absPos = true, absExt = true;
  let totalE = 0;
  let maxZ = 0;
  let minZ = Infinity;

  const meta = {
    time: 0, hasTime: false,
    filament: 0, hasFilament: false,
    weight: 0, hasWeight: false,
    layerHeight: 0, hasLayerHeight: false,
    layers: 0, hasLayers: false,
    maxZ: 0,
  };

  const travel = new NumBuf(Float32Array, 1 << 14);

  // Tracks the current run of extruding moves so we can spot closed loops.
  // Perimeter walls are printed as closed loops; infill is printed as open
  // runs. That distinction is what lets comment-less files keep their walls.
  let path = null;

  function closePath() {
    if (path === null) return;
    const dx = path.ex - path.sx;
    const dy = path.ey - path.sy;
    if (path.count >= 4 && dx * dx + dy * dy <= 0.25 && layer !== null) {
      layer.loops.push({
        start: path.start,
        end: layer.coords.n / 6,
        area: Math.abs(path.area),
        minX: path.minX, minY: path.minY,
        maxX: path.maxX, maxY: path.maxY,
      });
    }
    path = null;
  }

  for (let i = 0; i < total; i++) {
    const raw = lines[i];
    if (raw.length === 0) continue;

    const semi = raw.indexOf(';');
    if (semi !== -1) {
      if (semi === 0) {
        // Comment-only line: slicer metadata and type markers live here.
        if (raw.length <= 200) {
          const ctext = raw.substring(1).trim().toUpperCase();
          const h = classifyComment(ctext);
          if (h !== null && h !== hint) { closePath(); hint = h; }
          if (ctext.startsWith('LAYER:')) pendingLayerMark = i;
          readMeta(ctext, meta);
        }
        continue;
      }
      // Cheap length guard first: thumbnails and long comments never matter.
      if (raw.length - semi <= 128) {
        const h = classifyComment(raw.substring(semi + 1).toUpperCase());
        if (h !== null && h !== hint) { closePath(); hint = h; }
      }
    }
    const end = semi === -1 ? raw.length : semi;

    // Non-motion commands (fan, temperature, ...) are kept per layer so a
    // reordered export can put them back.
    if (collect) {
      const trimmed = raw.trim();
      if (trimmed.length > 0 && !/^(G[0-3]|G9[01]|M8[23])\b/i.test(trimmed)) {
        if (layer === null) source.headExtras.push(trimmed);
        else layer.extras.push(trimmed);
      }
    }

    let p = 0;
    while (p < end && raw.charCodeAt(p) <= 32) p++;
    if (p >= end) continue;

    const letter = raw.charCodeAt(p) | 32; // lower-case G/M
    if (letter !== 103 && letter !== 109) continue; // 'g' or 'm'

    // Command number (G0/G1/G2/G3/G90/G91, M82/M83).
    let q = p + 1;
    let cmd = 0;
    let digits = false;
    while (q < end) {
      const c = raw.charCodeAt(q);
      if (c >= 48 && c <= 57) { cmd = cmd * 10 + (c - 48); digits = true; q++; }
      else if (c === 46) { // fraction on the command word: G1.5 -> treat as G1
        q++;
        while (q < end && raw.charCodeAt(q) >= 48 && raw.charCodeAt(q) <= 57) q++;
        break;
      } else break;
    }
    if (!digits) continue;

    if (letter === 109) { // M
      if (cmd === 82) absExt = true;
      else if (cmd === 83) absExt = false;
      continue;
    }

    if (cmd === 90) { absPos = true; continue; }
    if (cmd === 91) { absPos = false; continue; }
    if (cmd !== 0 && cmd !== 1 && cmd !== 2 && cmd !== 3) continue;

    // Parameter scan.
    let ax = NaN, ay = NaN, az = NaN, ae = NaN, ai = 0, aj = 0, ar = NaN;
    let r = q;
    while (r < end) {
      const c = raw.charCodeAt(r);
      if (c <= 32) { r++; continue; }
      const key = c | 32;
      if (key < 97 || key > 122) { r++; continue; }
      r++;
      const num = readNumber(raw, r, end);
      if (num.ok) r = num.i;
      switch (key) {
        case 120: ax = num.v; break; // x
        case 121: ay = num.v; break; // y
        case 122: az = num.v; break; // z
        case 101: ae = num.v; break; // e
        case 105: ai = num.v; break; // i
        case 106: aj = num.v; break; // j
        case 114: ar = num.v; break; // r
        default: break;
      }
    }

    const nx = Number.isNaN(ax) ? cx : (absPos ? ax : cx + ax);
    const ny = Number.isNaN(ay) ? cy : (absPos ? ay : cy + ay);
    const nz = Number.isNaN(az) ? cz : (absPos ? az : cz + az);

    let extruding = false;
    let deltaE = 0;
    if (!Number.isNaN(ae)) {
      const target = absExt ? ae : ce + ae;
      const dE = target - ce;
      ce = target;
      if (dE > 0.0001) { extruding = true; deltaE = dE; totalE += dE; }
    }

    if (extruding) {
      if (nz > maxZ) maxZ = nz;
      if (nz < minZ) minZ = nz;

      if (layer === null || Math.abs(nz - layer.z) > 1e-3) {
        closePath();
        layer = {
          z: nz,
          coords: new NumBuf(Float32Array, 2048),
          hints: new NumBuf(Uint8Array, 512),
          e: new NumBuf(Float32Array, 512),
          ambiguous: false,
          loops: [],
          extras: [],
          zMove: lastZMove,
        };
        layers.push(layer);
        if (source.firstLayerLine < 0) {
          source.firstLayerLine = pendingLayerMark >= 0 ? pendingLayerMark : i;
        }
      }
      if (hint === HINT.AUTO || hint === HINT.SOLID) layer.ambiguous = true;
      source.lastExtrusionLine = i;

      const segStart = layer.coords.n / 6;

      if (cmd === 2 || cmd === 3) {
        const centre = arcCentre(cx, cy, nx, ny, ai, aj, Number.isNaN(ar) ? null : ar, cmd === 2);
        const pts = centre ? arcPoints(cx, cy, cz, nx, ny, nz, centre.x, centre.y, cmd === 2) : null;
        if (pts) {
          for (let k = 0; k < pts.length - 1; k++) {
            layer.coords.push6(pts[k].x, pts[k].y, pts[k].z, pts[k + 1].x, pts[k + 1].y, pts[k + 1].z);
            layer.hints.push(hint);
            layer.e.push(k === 0 ? deltaE : 0);
          }
        } else {
          layer.coords.push6(cx, cy, cz, nx, ny, nz);
          layer.hints.push(hint);
          layer.e.push(deltaE);
        }
      } else {
        layer.coords.push6(cx, cy, cz, nx, ny, nz);
        layer.hints.push(hint);
        layer.e.push(deltaE);
      }

      if (hint === HINT.AUTO) {
        if (path === null) {
          path = {
            sx: cx, sy: cy, ex: nx, ey: ny,
            area: 0, count: 0, start: segStart,
            minX: Math.min(cx, nx), minY: Math.min(cy, ny),
            maxX: Math.max(cx, nx), maxY: Math.max(cy, ny),
          };
        } else {
          if (nx < path.minX) path.minX = nx;
          if (nx > path.maxX) path.maxX = nx;
          if (ny < path.minY) path.minY = ny;
          if (ny > path.maxY) path.maxY = ny;
        }
        path.area += (cx * ny - nx * cy) * 0.5;
        path.ex = nx;
        path.ey = ny;
        path.count++;
      } else if (path !== null) {
        closePath();
      }
    } else {
      if (path !== null) closePath();
      if (!Number.isNaN(az) && nz !== cz) lastZMove = raw.trim();
      if (cx !== nx || cy !== ny || cz !== nz) {
        travel.push6(cx, cz, -cy, nx, nz, -ny);
      }
    }

    cx = nx; cy = ny; cz = nz;

    if (onProgress !== null && i % yieldEvery === 0) {
      onProgress(i / total);
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  closePath();

  /* ---------------- structure resolution ---------------- */

  const out = {
    outer: new NumBuf(Float32Array, 1 << 14),
    inner: new NumBuf(Float32Array, 1 << 14),
    top: new NumBuf(Float32Array, 1 << 14),
    bottom: new NumBuf(Float32Array, 1 << 14),
    infill: new NumBuf(Float32Array, 1 << 14),
  };

  const grids = new Map();
  const getGrid = (index) => {
    if (index < 0 || index >= layers.length) return null;
    let grid = grids.get(index);
    if (grid === undefined) {
      const layer = layers[index];
      grid = buildGrid(layer, wallMaskFor(layer));
      grids.set(index, grid);
    }
    return grid;
  };

  const counts = { outer: 0, inner: 0, top: 0, bottom: 0, infill: 0, travel: travel.n / 6 };
  const perLayer = debug ? layers.map(() => ({ outer: 0, inner: 0, top: 0, bottom: 0, infill: 0 })) : null;
  const STRUCTURE_KEYS = ['outer', 'inner', 'top', 'bottom', 'infill'];
  const layerInfo = [];
  const collected = collect ? [] : null;

  for (let li = 0; li < layers.length; li++) {
    const L = layers[li];
    const coords = L.coords.a;
    const hints = L.hints.a;
    const n = L.coords.n;

    const walls = wallMaskFor(L);
    const loopOf = loopMapFor(L);
    const hasWalls = walls !== null;
    const grid = hasWalls || L.ambiguous ? getGrid(li) : null;

    // In "merged" mode the outline/hole split is geometric, so topology must run
    // for every layer that has walls — a file that labels everything "outer" still
    // has hole walls that must be inner.
    const useTopology = wallMode === 'merged';
    const needsTopology = hasWalls && useTopology;
    const outerCells = needsTopology && grid ? outerWallCells(grid) : null;

    let above = null, below = null;
    if (L.ambiguous) {
      above = getGrid(li + 1);
      below = getGrid(li - 1);
    }

    // In "perimeters" mode the slicer's labels decide, but only when the layer
    // actually distinguishes them: a file that calls every perimeter "perimeter"
    // must not end up with all of its walls classified as inner.
    let hasOuterLabel = false;
    if (!useTopology && hasWalls) {
      for (let k = 0; k < n / 6; k++) {
        if (walls[k] === 1 && hints[k] === HINT.OUTER) { hasOuterLabel = true; break; }
      }
    }

    const layerStart = {};
    for (const key of STRUCTURE_KEYS) layerStart[key] = out[key].n / 6;

    const collectCoords = collect ? new Float32Array(n) : null;
    const collectCats = collect ? new Uint8Array(n / 6).fill(255) : null; // 255 = skipped
    const collectE = collect ? new Float32Array(n / 6) : null;

    for (let s = 0, k = 0; s < n; s += 6, k++) {
      const h = hints[k];
      if (h === HINT.SKIP) continue;

      let category;
      if (hasWalls && walls[k] === 1) {
        // Outer vs inner. Default rule is topological (a thick wall is one outer
        // wall); "perimeters" mode trusts the slicer's own outer/inner labels so
        // that the 2nd+ perimeters really are inner.
        if (!useTopology) {
          category = h === HINT.INNER && hasOuterLabel ? 'inner' : 'outer';
        } else {
          let outer = true;
          if (outerCells) {
            const mx = (coords[s] + coords[s + 3]) * 0.5;
            const my = (coords[s + 1] + coords[s + 4]) * 0.5;
            const gx = ((mx - grid.x0) / grid.cell) | 0;
            const gy = ((my - grid.y0) / grid.cell) | 0;
            outer = gx >= 0 && gx < grid.w && gy >= 0 && gy < grid.h && outerCells[gy * grid.w + gx] === 1;
          }
          category = outer ? 'outer' : 'inner';
        }
        resolution.topology++;
        if (loopOf !== null && loopOf[k] !== 0xffff) resolution.loop++;
      } else if (h === HINT.SOLID || h === HINT.AUTO) {
        const coverAbove = neighbourCoverage(above, coords[s], coords[s + 1], coords[s + 3], coords[s + 4]);
        const coverBelow = neighbourCoverage(below, coords[s], coords[s + 1], coords[s + 3], coords[s + 4]);
        if (coverBelow < COVERAGE_THRESHOLD) category = 'bottom';
        else if (coverAbove < COVERAGE_THRESHOLD) category = 'top';
        else category = 'infill';
        resolution.geometry++;
      } else {
        category = HINT_TO_CATEGORY[h];
        resolution.comment++;
      }

      out[category].push6(
        coords[s], coords[s + 2], -coords[s + 1],
        coords[s + 3], coords[s + 5], -coords[s + 4],
      );
      counts[category]++;
      if (perLayer) perLayer[li][category]++;

      if (collect) {
        collectCoords[s] = coords[s];
        collectCoords[s + 1] = coords[s + 1];
        collectCoords[s + 2] = coords[s + 2];
        collectCoords[s + 3] = coords[s + 3];
        collectCoords[s + 4] = coords[s + 4];
        collectCoords[s + 5] = coords[s + 5];
        collectCats[k] = CATEGORY_INDEX[category];
        collectE[k] = L.e.a[k] || 0;
      }
    }

    const ranges = {};
    for (const key of STRUCTURE_KEYS) ranges[key] = [layerStart[key], out[key].n / 6];
    layerInfo.push({ z: L.z, ranges });

    if (collect) {
      collected.push({
        z: L.z,
        coords: collectCoords,
        cats: collectCats,
        e: collectE,
        extras: L.extras || [],
        zMove: L.zMove || null,
      });
    }

    if (li > 1) grids.delete(li - 2);
  }

  const segments = {};
  for (const name of CATEGORIES) {
    segments[name] = name === 'travel' ? travel.view() : out[name].view();
  }

  const computedLayerHeight = layers.length > 1
    ? (maxZ - minZ) / (layers.length - 1)
    : 0;

  const filamentMetres = meta.hasFilament ? meta.filament : totalE / 1000;
  const layerHeight = meta.hasLayerHeight ? meta.layerHeight : computedLayerHeight;

  return {
    segments,
    layerInfo,
    layers: collected,
    source,
    stats: {
      layers: meta.hasLayers ? meta.layers : layers.length,
      layerHeight: Math.round(layerHeight * 1000) / 1000,
      height: meta.maxZ || maxZ,
      filament: filamentMetres,
      weight: meta.hasWeight ? meta.weight : filamentMetres * 2.98, // PLA, 1.75 mm
      time: meta.hasTime ? meta.time : 0,
      counts,
      durationMs: Date.now() - started,
      perLayer,
      resolution: {
        slicer: slicer.name,
        slicerId: slicer.id,
        dialect: slicer.dialect,
        detectedFrom: slicer.source,
        wallMode,
        byComment: resolution.comment,
        byGeometry: resolution.geometry,
        byTopology: resolution.topology,
        byLoop: resolution.loop,
      },
      fromFile: {
        time: meta.hasTime,
        filament: meta.hasFilament,
        weight: meta.hasWeight,
        layerHeight: meta.hasLayerHeight,
        layers: meta.hasLayers,
      },
    },
  };
}
