import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGCode, classifyComment, HINT } from '../src/parser.js';

/* ------------------------------------------------------------------ *
 * Fixture builder: a solid cube printed with two perimeters and a
 * dense fill on every layer, so top/bottom can only come from geometry.
 * ------------------------------------------------------------------ */

const COMMENT_STYLES = {
  prusa: {
    outer: ';TYPE:External perimeter',
    inner: ';TYPE:Perimeter',
    solid: ';TYPE:Solid infill',
    fill: ';TYPE:Internal infill',
    top: ';TYPE:Top solid infill',
    bottom: ';TYPE:Bottom solid infill',
  },
  orca: {
    outer: '; FEATURE: Outer wall',
    inner: '; FEATURE: Inner wall',
    solid: '; FEATURE: Internal solid infill',
    fill: '; FEATURE: Sparse infill',
    top: '; FEATURE: Top surface',
    bottom: '; FEATURE: Bottom surface',
  },
  cura: {
    outer: ';TYPE:WALL-OUTER',
    inner: ';TYPE:WALL-INNER',
    solid: ';TYPE:SKIN',
    fill: ';TYPE:FILL',
    top: ';TYPE:SKIN',
    bottom: ';TYPE:SKIN',
  },
  plain: { outer: '', inner: '', solid: '', fill: '', top: '', bottom: '' },
};

function buildCube({ layers = 3, size = 20, perimeters = 2, style = 'prusa', fillComment = null } = {}) {
  const C = COMMENT_STYLES[style];
  const out = ['; test fixture'];
  let e = 0;
  let px = 0;
  let py = 0;

  const move = (x, y) => {
    e += Math.hypot(x - px, y - py) * 0.04;
    out.push(`G1 X${x.toFixed(3)} Y${y.toFixed(3)} E${e.toFixed(5)}`);
    px = x; py = y;
  };
  const jump = (x, y) => {
    out.push(`G0 X${x.toFixed(3)} Y${y.toFixed(3)}`);
    px = x; py = y;
  };
  const square = (inset, comment) => {
    if (comment) out.push(comment);
    const a = inset;
    const b = size - inset;
    jump(a, a);
    move(b, a);
    move(b, b);
    move(a, b);
    move(a, a);
  };

  for (let l = 0; l < layers; l++) {
    out.push(`G1 Z${(0.2 + l * 0.2).toFixed(3)} F600`);
    for (let p = 0; p < perimeters; p++) square(p, p === 0 ? C.outer : C.inner);

    out.push(fillComment || C.solid);
    for (let y = 1; y < size; y++) {
      const x0 = 1;
      const x1 = size - 1;
      if (y % 2 === 1) { jump(x0, y); move(x1, y); } else { jump(x1, y); move(x0, y); }
    }
  }

  out.push('M84');
  return out.join('\n');
}

const count = (segments, category) => segments[category].length / 6;

/* ------------------------------------------------------------------ *
 * Comment classification
 * ------------------------------------------------------------------ */

test('classifies slicer type comments', () => {
  const cases = [
    ['TYPE:External perimeter', HINT.OUTER],
    ['TYPE:Perimeter', HINT.INNER],
    ['TYPE:WALL-OUTER', HINT.OUTER],
    ['TYPE:WALL-INNER', HINT.INNER],
    ['TYPE:SKIN', HINT.SOLID],
    ['TYPE:FILL', HINT.INFILL],
    ['TYPE:Top solid infill', HINT.TOP],
    ['TYPE:Bottom solid infill', HINT.BOTTOM],
    ['TYPE:Support material', HINT.SKIP],
    ['TYPE:Skirt/Brim', HINT.SKIP],
    ['TYPE:Gap fill', HINT.INFILL],
    ['TYPE:Custom', null],
    ['FEATURE: Outer wall', HINT.OUTER],
    ['FEATURE: Inner wall', HINT.INNER],
    ['FEATURE: Sparse infill', HINT.INFILL],
    ['FEATURE: Top surface', HINT.TOP],
    ['FEATURE: Bottom surface', HINT.BOTTOM],
    ['FEATURE: Internal solid infill', HINT.SOLID],
    ['FEATURE: Support', HINT.SKIP],
    ['feature outer perimeter', HINT.OUTER],
    ['feature solid layer', HINT.SOLID],
    ['WALL-OUTER', HINT.OUTER],
  ];

  for (const [text, expected] of cases) {
    assert.equal(classifyComment(text), expected, `comment "${text}"`);
  }
});

test('ignores comments that carry no structure', () => {
  for (const text of ['LAYER:3', 'Z:0.4', 'HEIGHT:0.2', 'WIDTH:0.45', 'MESH:foo', '']) {
    assert.equal(classifyComment(text), null, `comment "${text}"`);
  }
});

test('top/bottom comments win over the generic perimeter words', () => {
  assert.equal(classifyComment('TYPE:Top surface'), HINT.TOP);
  assert.equal(classifyComment('TYPE:Bottom surface'), HINT.BOTTOM);
  assert.notEqual(classifyComment('TYPE:Top solid infill'), HINT.OUTER);
});

/* ------------------------------------------------------------------ *
 * End-to-end structures
 * ------------------------------------------------------------------ */

test('splits outer wall, inner wall, top, bottom and infill (PrusaSlicer)', async () => {
  const { segments, stats } = await parseGCode(buildCube({ style: 'prusa' }));

  assert.equal(stats.layers, 3);
  assert.equal(count(segments, 'outer'), 4 * 3, 'four outer segments per layer');
  assert.equal(count(segments, 'inner'), 4 * 3, 'four inner segments per layer');
  assert.equal(count(segments, 'bottom'), 19, 'first layer fill is bottom');
  assert.equal(count(segments, 'top'), 19, 'last layer fill is top');
  assert.equal(count(segments, 'infill'), 19, 'middle layer fill is infill');
});

test('handles OrcaSlicer / Bambu FEATURE comments', async () => {
  const { segments } = await parseGCode(buildCube({ style: 'orca' }));

  assert.equal(count(segments, 'outer'), 12);
  assert.equal(count(segments, 'inner'), 12);
  assert.equal(count(segments, 'bottom'), 19);
  assert.equal(count(segments, 'top'), 19);
});

test('Cura SKIN is resolved into top/bottom by geometry', async () => {
  const { segments } = await parseGCode(buildCube({ style: 'cura' }));

  assert.equal(count(segments, 'outer'), 12);
  assert.equal(count(segments, 'inner'), 12);
  assert.equal(count(segments, 'bottom'), 19);
  assert.equal(count(segments, 'top'), 19);
  assert.equal(count(segments, 'infill'), 19);
});

test('file with no structure comments still gets walls from closed loops', async () => {
  const { segments } = await parseGCode(buildCube({ style: 'plain' }));

  assert.equal(count(segments, 'outer'), 12, 'outer loop per layer');
  assert.equal(count(segments, 'inner'), 12, 'second loop is nested -> inner');
  assert.equal(count(segments, 'bottom'), 19);
  assert.equal(count(segments, 'top'), 19);
});

test('explicit top/bottom comments are not overridden by geometry', async () => {
  const gcode = buildCube({ style: 'prusa', fillComment: ';TYPE:Top solid infill' });
  const { segments } = await parseGCode(gcode);

  assert.equal(count(segments, 'top'), 19 * 3);
  assert.equal(count(segments, 'bottom'), 0);
});

/* ------------------------------------------------------------------ *
 * Movement / coordinate handling
 * ------------------------------------------------------------------ */

test('relative positioning and relative extrusion stay consistent', async () => {
  const relative = [
    'G91',
    'M83',
    'G1 X10 Y0 E0.40000',
    'G1 X0 Y10 E0.40000',
    'G1 X-10 Y0 E0.40000',
    'G1 X0 Y-10 E0.40000',
  ].join('\n');

  const absolute = [
    'G90',
    'M82',
    'G1 X0 Y0',
    'G1 X10 Y0 E0.40000',
    'G1 X10 Y10 E0.80000',
    'G1 X0 Y10 E1.20000',
    'G1 X0 Y0 E1.60000',
  ].join('\n');

  const a = await parseGCode(relative);
  const b = await parseGCode(absolute);

  assert.equal(count(a.segments, 'outer'), 4);
  assert.equal(count(a.segments, 'outer'), count(b.segments, 'outer'));
  assert.equal(a.stats.filament.toFixed(4), b.stats.filament.toFixed(4));
});

test('non-extruding moves become travel only', async () => {
  const { segments } = await parseGCode('G0 X10 Y10\nG0 X20 Y20\nG1 X30 Y30');

  assert.equal(count(segments, 'travel'), 3, 'G1 without E is still a travel move');
  assert.equal(count(segments, 'outer'), 0);
  assert.equal(count(segments, 'infill'), 0);
});

test('arcs are expanded into multiple segments', async () => {
  const gcode = [';TYPE:WALL-OUTER', 'G1 X0 Y0 Z0.2', 'G2 X10 Y0 I5 J0 E1.0'].join('\n');
  const { segments } = await parseGCode(gcode);

  assert.ok(count(segments, 'outer') > 4, 'clockwise half circle is subdivided');
});

test('support and skirt geometry is excluded from the model', async () => {
  const gcode = [
    ';TYPE:Support material',
    'G1 X0 Y0 Z0.2',
    'G1 X10 Y0 E1',
    ';TYPE:Skirt',
    'G1 X10 Y10 E2',
  ].join('\n');
  const { segments } = await parseGCode(gcode);

  assert.equal(count(segments, 'outer'), 0);
  assert.equal(count(segments, 'infill'), 0);
  assert.equal(count(segments, 'bottom'), 0);
});

/* ------------------------------------------------------------------ *
 * Metadata
 * ------------------------------------------------------------------ */

test('reads slicer metadata from comments', async () => {
  const gcode = [
    ';TIME:3725',
    ';Filament used: 12.34m',
    ';LAYER HEIGHT: 0.2',
    ';TOTAL LAYER NUMBER: 42',
    'G1 Z0.2',
    'G1 X10 Y0 E1',
  ].join('\n');

  const { stats } = await parseGCode(gcode);

  assert.equal(stats.time, 3725);
  assert.equal(stats.filament, 12.34);
  assert.equal(stats.layerHeight, 0.2);
  assert.equal(stats.layers, 42);
  assert.ok(Math.abs(stats.weight - 12.34 * 2.98) < 0.01, 'weight derived from filament');
});

test('parses a human formatted printing time', async () => {
  const gcode = [';MODEL PRINTING TIME: 1h 2m 3s', 'G1 Z0.2', 'G1 X10 Y0 E1'].join('\n');
  const { stats } = await parseGCode(gcode);

  assert.equal(stats.time, 3600 + 120 + 3);
});

test('windows CRLF line endings parse identically', async () => {
  const gcode = buildCube({ style: 'prusa' }).replace(/\n/g, '\r\n');
  const { segments } = await parseGCode(gcode);

  assert.equal(count(segments, 'outer'), 12);
  assert.equal(count(segments, 'top'), 19);
  assert.equal(count(segments, 'bottom'), 19);
});

test('a thin wall standing on a surface does not hide that top surface', async () => {
  // Reproduces the UM2 Bowden clip: a narrow solid flange with a wall running
  // along both of its edges. The wall above must not mark the whole flange as
  // "covered", or the part ends up with no top surface at all.
  const lines = ['G90', 'M82'];
  let e = 0;
  let px = 0;
  let py = 0;

  const move = (x, y) => {
    e += Math.hypot(x - px, y - py) * 0.04;
    lines.push(`G1 X${x} Y${y} E${e.toFixed(5)}`);
    px = x;
    py = y;
  };
  const jump = (x, y) => {
    lines.push(`G0 X${x} Y${y}`);
    px = x;
    py = y;
  };
  const square = () => {
    jump(0, 0);
    move(20, 0);
    move(20, 20);
    move(0, 20);
    move(0, 0);
  };
  const flange = () => {
    for (let y = 1; y <= 19; y++) { jump(9, y); move(11, y); }
  };

  for (let layer = 0; layer < 3; layer++) {
    lines.push(`G1 Z${(0.2 + layer * 0.2).toFixed(2)}`);
    lines.push(';TYPE:WALL-OUTER');
    square();
    if (layer < 2) {
      lines.push(';TYPE:SKIN');
      flange();
    } else {
      // A rib standing on each edge of the flange.
      lines.push(';TYPE:WALL-OUTER');
      jump(9, 0); move(9, 20);
      jump(11, 0); move(11, 20);
    }
  }

  const { segments } = await parseGCode(lines.join('\n'));

  assert.equal(count(segments, 'bottom'), 19, 'first flange layer is the bottom');
  assert.equal(count(segments, 'top'), 19, 'second flange layer is the top, despite the ribs above');
  assert.equal(count(segments, 'infill'), 0, 'no flange segment is treated as buried');
});

test('layerInfo ranges cover every segment', async () => {
  const { segments, layerInfo } = await parseGCode(buildCube({ style: 'prusa' }));

  assert.equal(layerInfo.length, 3);
  for (const cat of ['outer', 'inner', 'top', 'bottom', 'infill']) {
    const covered = layerInfo.reduce((sum, layer) => sum + (layer.ranges[cat][1] - layer.ranges[cat][0]), 0);
    assert.equal(covered, segments[cat].length / 6, `${cat} is fully covered by layer ranges`);
  }
});

test('every category is always present', async () => {
  const { segments } = await parseGCode('G1 X1 Y1 E1');
  for (const key of ['outer', 'inner', 'top', 'bottom', 'infill', 'travel']) {
    assert.ok(segments[key] instanceof Float32Array, `${key} is a Float32Array`);
  }
});
