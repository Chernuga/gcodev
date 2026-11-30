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

/** Internal per-segment labels (kept as small ints for compact per-layer arrays). */
export const HINT = {
  AUTO: 0, // no comment told us anything -> resolve geometrically
  OUTER: 1,
  INNER: 2,
  TOP: 3,
  BOTTOM: 4,
  SOLID: 5, // "solid infill" / "skin": top or bottom, decided by neighbours
  INFILL: 6,
  SKIP: 7, // support / skirt / brim / prime tower: not part of the model
};

const HINT_TO_CATEGORY = {
  [HINT.OUTER]: 'outer',
  [HINT.INNER]: 'inner',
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

// Neighbour tests: how finely a segment is sampled, how wide the probe is, and
// how much of a segment must be covered for the layer above/below to count.
// The probe is deliberately about one extrusion width: something standing ON a
// surface (a wall, a rib) must not turn the whole surface into "not top".
const NEIGHBOUR_RADIUS = 0; // in grid cells, so ~0.5 mm
const COVERAGE_SAMPLES = 9;
const COVERAGE_THRESHOLD = 0.5;

function buildGrid(layer) {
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
  const data = new Uint8Array(w * h);
  const step = cell * 0.5;

  for (let i = 0; i < n; i += 6) {
    const x1 = coords[i], y1 = coords[i + 1];
    const dx = coords[i + 3] - x1;
    const dy = coords[i + 4] - y1;
    const len = Math.sqrt(dx * dx + dy * dy);
    const steps = len < step ? 1 : Math.ceil(len / step);
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const gx = ((x1 + dx * t - x0) / cell) | 0;
      const gy = ((y1 + dy * t - y0) / cell) | 0;
      if (gx >= 0 && gx < w && gy >= 0 && gy < h) data[gy * w + gx] = 1;
    }
  }

  return { data, w, h, x0, y0, cell };
}

function occupiedNear(grid, x, y, radius) {
  if (!grid) return false;
  const cx = ((x - grid.x0) / grid.cell) | 0;
  const cy = ((y - grid.y0) / grid.cell) | 0;
  const { data, w, h } = grid;
  const xLo = Math.max(0, cx - radius), xHi = Math.min(w - 1, cx + radius);
  const yLo = Math.max(0, cy - radius), yHi = Math.min(h - 1, cy + radius);
  for (let gy = yLo; gy <= yHi; gy++) {
    const row = gy * w;
    for (let gx = xLo; gx <= xHi; gx++) {
      if (data[row + gx]) return true;
    }
  }
  return false;
}

/**
 * Fraction of a segment with material in the neighbouring layer.
 *
 * This has to be a ratio, not a yes/no probe. A thin wall standing on top of a
 * surface (an arm, a rib, a boss) would otherwise mark the whole surface below
 * it as "covered", which is how a part whose top is mostly open air ends up
 * with no top surface at all.
 */
function neighbourCoverage(grid, x1, y1, x2, y2) {
  if (!grid) return 0;
  let hits = 0;
  for (let i = 0; i < COVERAGE_SAMPLES; i++) {
    const t = (i + 0.5) / COVERAGE_SAMPLES;
    if (occupiedNear(grid, x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, NEIGHBOUR_RADIUS)) hits++;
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
 * Main entry point
 * ------------------------------------------------------------------ */

/**
 * @param {string} text raw G-code
 * @param {{ onProgress?: (fraction:number)=>void, yieldEvery?: number }} [options]
 * @returns {Promise<{segments: Record<string, Float32Array>, stats: object}>}
 */
export async function parseGCode(text, options = {}) {
  const { onProgress = null, yieldEvery = 25000, debug = false } = options;
  const started = Date.now();

  const lines = text.split('\n');
  const total = lines.length;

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
    if (!Number.isNaN(ae)) {
      const target = absExt ? ae : ce + ae;
      const dE = target - ce;
      ce = target;
      if (dE > 0.0001) { extruding = true; totalE += dE; }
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
          ambiguous: false,
          loops: [],
        };
        layers.push(layer);
      }
      if (hint === HINT.AUTO || hint === HINT.SOLID) layer.ambiguous = true;

      const segStart = layer.coords.n / 6;

      if (cmd === 2 || cmd === 3) {
        const centre = arcCentre(cx, cy, nx, ny, ai, aj, Number.isNaN(ar) ? null : ar, cmd === 2);
        const pts = centre ? arcPoints(cx, cy, cz, nx, ny, nz, centre.x, centre.y, cmd === 2) : null;
        if (pts) {
          for (let k = 0; k < pts.length - 1; k++) {
            layer.coords.push6(pts[k].x, pts[k].y, pts[k].z, pts[k + 1].x, pts[k + 1].y, pts[k + 1].z);
            layer.hints.push(hint);
          }
        } else {
          layer.coords.push6(cx, cy, cz, nx, ny, nz);
          layer.hints.push(hint);
        }
      } else {
        layer.coords.push6(cx, cy, cz, nx, ny, nz);
        layer.hints.push(hint);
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
    let g = grids.get(index);
    if (g === undefined) {
      g = buildGrid(layers[index]);
      grids.set(index, g);
    }
    return g;
  };

  const counts = { outer: 0, inner: 0, top: 0, bottom: 0, infill: 0, travel: travel.n / 6 };
  const perLayer = debug ? layers.map(() => ({ outer: 0, inner: 0, top: 0, bottom: 0, infill: 0 })) : null;
  const STRUCTURE_KEYS = ['outer', 'inner', 'top', 'bottom', 'infill'];
  const layerInfo = [];

  for (let li = 0; li < layers.length; li++) {
    const L = layers[li];
    const coords = L.coords.a;
    const hints = L.hints.a;
    const n = L.coords.n;

    let above = null, below = null;
    if (L.ambiguous) {
      above = getGrid(li + 1);
      below = getGrid(li - 1);
    }

    // Map segment index -> closed loop, and how deeply each loop is nested.
    // Depth 0 is an outer boundary; anything nested inside is an inner wall.
    let loopOf = null;
    let loopDepth = null;
    if (L.ambiguous && L.loops.length > 0) {
      const count = n / 6;
      loopOf = new Uint16Array(count).fill(0xffff);
      loopDepth = new Uint8Array(L.loops.length);
      for (let i = 0; i < L.loops.length; i++) {
        const lp = L.loops[i];
        for (let s = lp.start; s < lp.end && s < count; s++) loopOf[s] = i;
      }
      for (let i = 0; i < L.loops.length; i++) {
        const a = L.loops[i];
        let depth = 0;
        for (let j = 0; j < L.loops.length; j++) {
          if (i === j) continue;
          const b = L.loops[j];
          if (b.area > a.area * 1.02 &&
              b.minX <= a.minX && b.maxX >= a.maxX &&
              b.minY <= a.minY && b.maxY >= a.maxY) depth++;
        }
        loopDepth[i] = depth;
      }
    }

    const layerStart = {};
    for (const key of STRUCTURE_KEYS) layerStart[key] = out[key].n / 6;

    for (let s = 0, k = 0; s < n; s += 6, k++) {
      const h = hints[k];
      if (h === HINT.SKIP) continue;

      let category;
      if (h === HINT.AUTO && loopOf !== null && loopOf[k] !== 0xffff) {
        category = loopDepth[loopOf[k]] === 0 ? 'outer' : 'inner';
      } else if (h === HINT.SOLID || h === HINT.AUTO) {
        const coverAbove = neighbourCoverage(above, coords[s], coords[s + 1], coords[s + 3], coords[s + 4]);
        const coverBelow = neighbourCoverage(below, coords[s], coords[s + 1], coords[s + 3], coords[s + 4]);
        if (coverBelow < COVERAGE_THRESHOLD) category = 'bottom';
        else if (coverAbove < COVERAGE_THRESHOLD) category = 'top';
        else category = 'infill';
      } else {
        category = HINT_TO_CATEGORY[h];
      }

      out[category].push6(
        coords[s], coords[s + 2], -coords[s + 1],
        coords[s + 3], coords[s + 5], -coords[s + 4],
      );
      counts[category]++;
      if (perLayer) perLayer[li][category]++;
    }

    const ranges = {};
    for (const key of STRUCTURE_KEYS) ranges[key] = [layerStart[key], out[key].n / 6];
    layerInfo.push({ z: L.z, ranges });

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
