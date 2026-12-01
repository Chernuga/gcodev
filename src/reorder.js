/**
 * Re-emit a parsed print in a chosen order, layer by layer.
 *
 * The parser gives us, per layer, every extruded segment with its structure tag
 * and its own extrusion delta. Re-ordering is therefore just a matter of walking
 * the groups in the requested order and writing new travel moves between them.
 *
 * Output uses relative extrusion (M83) so each segment keeps the exact amount of
 * filament it had in the source file, no matter where it lands in the new order.
 */

const CATEGORY_BY_INDEX = ['outer', 'inner', 'top', 'bottom', 'infill'];

export { CATEGORY_BY_INDEX };

// The three printable groups. Top and bottom are solid *fill*, so they travel
// with infill and keep their relative order inside it.
export const GROUP_MEMBERS = {
  outer: [0],
  inner: [1],
  infill: [2, 3, 4],
};

/**
 * Segment indices of one layer in the requested print order.
 * Shared by the preview timeline and the G-code writer so both agree.
 */
export function orderLayerSegments(layer, order, isVisible = () => true) {
  const indices = [];

  for (const group of order) {
    const members = GROUP_MEMBERS[group];
    if (!members) continue;
    for (let i = 0; i < layer.cats.length; i++) {
      const catIndex = layer.cats[i];
      if (catIndex === 255) continue;
      if (members.indexOf(catIndex) === -1) continue;
      if (!isVisible(CATEGORY_BY_INDEX[catIndex])) continue;
      indices.push(i);
    }
  }

  return indices;
}

const TYPE_COMMENT = {
  outer: ';TYPE:WALL-OUTER',
  inner: ';TYPE:WALL-INNER',
  top: ';TYPE:TOP SOLID INFILL',
  bottom: ';TYPE:BOTTOM SOLID INFILL',
  infill: ';TYPE:INFILL',
};

export const PRINT_ORDERS = [
  { id: 'infill-inner-outer', label: 'Infill → Inner → Outer', order: ['infill', 'inner', 'outer'] },
  { id: 'infill-outer-inner', label: 'Infill → Outer → Inner', order: ['infill', 'outer', 'inner'] },
  { id: 'inner-infill-outer', label: 'Inner → Infill → Outer', order: ['inner', 'infill', 'outer'] },
  { id: 'inner-outer-infill', label: 'Inner → Outer → Infill', order: ['inner', 'outer', 'infill'] },
  { id: 'outer-inner-infill', label: 'Outer → Inner → Infill', order: ['outer', 'inner', 'infill'] },
  { id: 'outer-infill-inner', label: 'Outer → Infill → Inner', order: ['outer', 'infill', 'inner'] },
];

const RETRACT_RE = /^G1\s+E(-?\d*\.?\d+)\s+F(\d+)\s*$/i;

/** Find the slicer's own retraction, so re-ordered travel does not string. */
function detectRetraction(lines) {
  let retractLength = 0;
  let retractFeed = 0;
  let primeLength = 0;

  for (const line of lines) {
    const text = line.trim();
    if (!text.startsWith('G1')) continue;
    const match = RETRACT_RE.exec(text);
    if (!match) continue;
    const value = parseFloat(match[1]);
    if (value < 0 && retractLength === 0) {
      retractLength = Math.abs(value);
      retractFeed = parseInt(match[2], 10);
    } else if (value > 0 && retractLength > 0 && primeLength === 0) {
      primeLength = value;
      break;
    }
  }

  if (primeLength === 0) primeLength = retractLength;
  return { retractLength, retractFeed: retractFeed || 2100, primeLength };
}

const fmt = (value) => value.toFixed(3);
const fmtE = (value) => value.toFixed(5);

/**
 * @param {{ text: string, parsed: object, order: string[], retract?: boolean, minTravel?: number }} options
 * @returns {string} complete G-code
 */
export function generateReorderedGCode({ text, parsed, order, retract = true, minTravel = 2 }) {
  const layers = parsed.layers;
  if (!layers || layers.length === 0) throw new Error('nothing to re-order');

  const lines = text.split('\n');
  const first = parsed.source && parsed.source.firstLayerLine >= 0
    ? parsed.source.firstLayerLine
    : 0;
  const last = parsed.source && parsed.source.lastExtrusionLine >= 0
    ? parsed.source.lastExtrusionLine
    : lines.length - 1;

  const preamble = lines.slice(0, first);
  const epilogue = lines.slice(last + 1);
  const { retractLength, retractFeed, primeLength } = detectRetraction(lines);

  const out = [];
  out.push(...preamble);
  out.push(`; re-ordered by gcodev: ${order.join(' -> ')}`);
  out.push('G90');
  out.push('M83 ; relative extrusion for the rewritten body');
  for (const extra of (parsed.source && parsed.source.headExtras) || []) out.push(extra);

  let px = null;
  let py = null;

  for (let layerIndex = 0; layerIndex < layers.length; layerIndex++) {
    const layer = layers[layerIndex];
    out.push(`;LAYER:${layerIndex}`);

    if (layer.zMove) out.push(layer.zMove);
    else out.push(`G0 Z${fmt(layer.z)}`);

    for (const extra of layer.extras) out.push(extra);

    for (const category of order) {
      const members = GROUP_MEMBERS[category];
      if (!members) continue;

      let currentType = -1;
      for (let i = 0; i < layer.cats.length; i++) {
        const catIndex = layer.cats[i];
        if (members.indexOf(catIndex) === -1) continue;

        const s = i * 6;
        const x1 = layer.coords[s];
        const y1 = layer.coords[s + 1];
        const x2 = layer.coords[s + 3];
        const y2 = layer.coords[s + 4];

        if (catIndex !== currentType) {
          out.push(TYPE_COMMENT[CATEGORY_BY_INDEX[catIndex]]);
          currentType = catIndex;
        }

        if (px !== x1 || py !== y1) {
          const distance = px === null ? Infinity : Math.hypot(x1 - px, y1 - py);
          const doRetract = retract && retractLength > 0 && distance > minTravel;
          if (doRetract) out.push(`G1 E-${fmtE(retractLength)} F${retractFeed}`);
          out.push(`G0 X${fmt(x1)} Y${fmt(y1)}`);
          if (doRetract) out.push(`G1 E${fmtE(primeLength)} F${retractFeed}`);
        }

        out.push(`G1 X${fmt(x2)} Y${fmt(y2)} E${fmtE(layer.e[i] || 0)}`);
        px = x2;
        py = y2;
      }
    }
  }

  out.push(...epilogue);
  return out.join('\n');
}
