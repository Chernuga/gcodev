import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { CATEGORIES, parseGCode } from './parser.js?v=20261201j';
import { PRINT_ORDERS, orderLayerSegments, generateReorderedGCode } from './reorder.js?v=20261201j';

const BUILD = '2026-12-01j';

/**
 * Visual style per structure. Widths are in millimetres (worldUnits), so a wall
 * is drawn at roughly one extrusion width regardless of the model size.
 */
const STYLE = {
  outer:  { color: 0xff3366, label: 'OUTER WALL', width: 0.45, on: true },
  inner:  { color: 0xff9f1c, label: 'INNER WALL', width: 0.42, on: true },
  top:    { color: 0xffe14d, label: 'TOP',        width: 0.45, on: true },
  bottom: { color: 0xa855f7, label: 'BOTTOM',     width: 0.45, on: true },
  infill: { color: 0x00ccff, label: 'INFILL',     width: 0.40, on: true },
  travel: { color: 0x3399ff, label: 'TRAVEL',     width: 0.12, on: false },
};

// Opaque first: depth testing resolves it exactly.
const MODES = ['fixedOpaque', 'fixedTransparent', 'varTransparent', 'varOpaque'];
const MODE_LABELS = ['FIXED (OPAQUE)', 'FIXED (TR)', 'VAR (TR)', 'VAR (OPAQUE)'];
const TRANSPARENT_MODES = new Set(['fixedTransparent', 'varTransparent']);
const MAX_BANDS = 700;
const TRANSPARENT_OPACITY = 0.45;

const CATEGORY_RGB = {};
for (const key of CATEGORIES) {
  // THREE.Color converts sRGB hex to the linear space the shader expects, so the
  // vertex-coloured timeline matches the material-coloured structure view.
  const colour = new THREE.Color(STYLE[key].color);
  CATEGORY_RGB[key] = [colour.r, colour.g, colour.b];
}
const INDEX_TO_CATEGORY = ['outer', 'inner', 'top', 'bottom', 'infill'];

let scene, camera, renderer, controls, grid;
let container;

const model = {
  opaque: { fixed: {}, var: {} },
  transparent: { fixed: [], var: [] },
  materials: [],
  layerYs: [],
  timeline: null,
};

const state = {
  modeIdx: 0,
  visible: {
    ...Object.fromEntries(CATEGORIES.map((c) => [c, STYLE[c].on])),
    grid: true,
  },
  segments: {},
  layerInfo: [],
  lengths: {},

  parsedResult: null,
  parsedText: '',
  fileName: '',

  order: PRINT_ORDERS[0].order,
  colorMode: 'structure',
  // "perimeters" by default: the slicer's outer/inner split is what makes the
  // Inner group (and the print-order feature) meaningful. Switch to "merged" to
  // treat a multi-perimeter wall as one outer wall instead.
  wallMode: 'perimeters',
  parseGeneration: 0,

  layers: 0,
  layer: 0,
  frac: 1,
  playing: false,
  scrub: false,

  totalSegments: 0,
  layerStart: null,
  layerCount: null,
  layerEStart: null,
  layerETotal: null,
  totalE: 0,
  totalTime: 0,
};

/* ------------------------------------------------------------------ *
 * Scene
 * ------------------------------------------------------------------ */

function init() {
  container = document.getElementById('canvas-container');

  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x071014);

  camera = new THREE.PerspectiveCamera(45, 1, 0.1, 20000);
  camera.position.set(160, 160, 160);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  container.appendChild(renderer.domElement);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.screenSpacePanning = true;
  controls.mouseButtons = {
    LEFT: THREE.MOUSE.ROTATE,
    MIDDLE: THREE.MOUSE.PAN,
    RIGHT: THREE.MOUSE.ROTATE,
  };
  controls.addEventListener('change', updateLayerOrder);

  grid = new THREE.GridHelper(200, 40, 0x39ff14, 0x112211);
  grid.material.transparent = true;
  grid.material.opacity = 0.18;
  scene.add(grid);

  resize();
  buildSettings();
  bindUI();
  const buildLabel = document.getElementById('buildId');
  if (buildLabel) buildLabel.textContent = 'BUILD ' + BUILD;
  animate();

  const params = new URLSearchParams(window.location.search);
  const remote = params.get('url');
  if (remote) loadFromUrl(remote);
  else if (params.has('demo')) loadDemo();
}

function resize() {
  const width = container.clientWidth || window.innerWidth;
  const height = container.clientHeight || window.innerHeight;
  if (width === 0 || height === 0) return;

  camera.aspect = width / height;
  camera.updateProjectionMatrix();
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height, false);

  for (const material of model.materials) {
    if (material.resolution) material.resolution.set(width, height);
  }
}

/* ------------------------------------------------------------------ *
 * Model building
 * ------------------------------------------------------------------ */

function buildModel() {
  const info = state.layerInfo || [];
  const res = new THREE.Vector2(renderer.domElement.width, renderer.domElement.height);

  for (const cat of CATEGORIES) {
    const positions = state.segments[cat];
    if (!positions || positions.length === 0) continue;

    const style = STYLE[cat];
    const fatGeometry = new LineSegmentsGeometry();
    fatGeometry.setPositions(positions);

    const thinGeometry = new THREE.BufferGeometry();
    thinGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));

    const fatMaterial = new LineMaterial({
      color: style.color,
      linewidth: style.width,
      worldUnits: true,
      resolution: res.clone(),
    });
    model.materials.push(fatMaterial);

    model.opaque.fixed[cat] = new LineSegments2(fatGeometry, fatMaterial);
    model.opaque.var[cat] = new THREE.LineSegments(
      thinGeometry,
      new THREE.LineBasicMaterial({ color: style.color }),
    );
  }

  const fatMaterials = {};
  const thinMaterials = {};
  for (const cat of CATEGORIES) {
    const style = STYLE[cat];
    fatMaterials[cat] = new LineMaterial({
      color: style.color,
      linewidth: style.width,
      worldUnits: true,
      transparent: true,
      opacity: TRANSPARENT_OPACITY,
      depthWrite: false,
      resolution: res.clone(),
    });
    thinMaterials[cat] = new THREE.LineBasicMaterial({
      color: style.color,
      transparent: true,
      opacity: TRANSPARENT_OPACITY + 0.05,
    });
    model.materials.push(fatMaterials[cat]);
  }

  const bandSize = Math.max(1, Math.ceil(info.length / MAX_BANDS));

  for (let start = 0; start < info.length; start += bandSize) {
    const end = Math.min(info.length, start + bandSize);
    const midY = (info[start].z + info[end - 1].z) / 2;
    const bandIndex = model.layerYs.length;

    for (const cat of CATEGORIES) {
      const first = info[start].ranges[cat];
      const last = info[end - 1].ranges[cat];
      if (!first || !last) continue;
      const from = first[0];
      const to = last[1];
      if (to <= from) continue;

      const slice = state.segments[cat].subarray(from * 6, to * 6);

      const fatGeometry = new LineSegmentsGeometry();
      fatGeometry.setPositions(slice);
      const fat = new LineSegments2(fatGeometry, fatMaterials[cat]);
      fat.userData = { cat, layer: bandIndex };
      model.transparent.fixed.push(fat);

      const thinGeometry = new THREE.BufferGeometry();
      thinGeometry.setAttribute('position', new THREE.Float32BufferAttribute(slice, 3));
      const thin = new THREE.LineSegments(thinGeometry, thinMaterials[cat]);
      thin.userData = { cat, layer: bandIndex };
      model.transparent.var.push(thin);
    }

    model.layerYs.push(midY);
  }

  const travel = state.segments.travel;
  if (travel && travel.length > 0) {
    const style = STYLE.travel;
    const fatGeometry = new LineSegmentsGeometry();
    fatGeometry.setPositions(travel);
    const fatMaterial = new LineMaterial({
      color: style.color,
      linewidth: style.width,
      worldUnits: true,
      transparent: true,
      opacity: 0.35,
      depthWrite: false,
      resolution: res.clone(),
    });
    const thinGeometry = new THREE.BufferGeometry();
    thinGeometry.setAttribute('position', new THREE.Float32BufferAttribute(travel, 3));

    const fat = new LineSegments2(fatGeometry, fatMaterial);
    fat.userData = { cat: 'travel', layer: -1 };
    fat.renderOrder = 1e6;
    model.transparent.fixed.push(fat);

    const thin = new THREE.LineSegments(
      thinGeometry,
      new THREE.LineBasicMaterial({ color: style.color, transparent: true, opacity: 0.35 }),
    );
    thin.userData = { cat: 'travel', layer: -1 };
    thin.renderOrder = 1e6;
    model.transparent.var.push(thin);

    model.materials.push(fatMaterial);
  }
}

/**
 * Build a single geometry in print order so the timeline can reveal the model
 * segment by segment. The order is the one picked in settings, so changing the
 * order genuinely re-sequences the preview (and the sequence colour ramp).
 */
function buildTimeline() {
  const layers = state.parsedResult && state.parsedResult.layers;
  if (!layers || layers.length === 0) return;

  const positions = [];
  const colors = [];
  const layerStart = new Int32Array(layers.length);
  const layerCount = new Int32Array(layers.length);
  const layerEStart = new Float32Array(layers.length);
  const layerETotal = new Float32Array(layers.length);
  const colour = new THREE.Color();

  let count = 0;
  let eTotal = 0;

  for (let li = 0; li < layers.length; li++) {
    const layer = layers[li];
    layerStart[li] = count;
    layerEStart[li] = eTotal;

    // Segment indices for this layer, grouped in the requested print order.
    const indices = orderLayerSegments(
      layer,
      state.order,
      (name) => state.visible[name],
    );

    let layerE = 0;
    const inLayer = indices.length;

    for (let pos = 0; pos < inLayer; pos++) {
      const i = indices[pos];
      const name = INDEX_TO_CATEGORY[layer.cats[i]];
      const s = i * 6;

      positions.push(
        layer.coords[s], layer.coords[s + 2], -layer.coords[s + 1],
        layer.coords[s + 3], layer.coords[s + 5], -layer.coords[s + 4],
      );

      if (state.colorMode === 'sequence' && inLayer > 1) {
        const t = pos / (inLayer - 1);
        colour.setHSL((1 - t) * 0.72, 0.85, 0.55);
        colors.push(colour.r, colour.g, colour.b, colour.r, colour.g, colour.b);
      } else {
        const rgb = CATEGORY_RGB[name];
        colors.push(rgb[0], rgb[1], rgb[2], rgb[0], rgb[1], rgb[2]);
      }

      count++;
      layerE += layer.e[i] || 0;
    }

    layerCount[li] = count - layerStart[li];
    layerETotal[li] = layerE;
    eTotal += layerE;
  }

  const res = new THREE.Vector2(renderer.domElement.width, renderer.domElement.height);
  const geometry = new LineSegmentsGeometry();
  geometry.setPositions(positions);
  geometry.setColors(colors);
  geometry.instanceCount = 0;

  const material = new LineMaterial({
    vertexColors: true,
    linewidth: 0.45,
    worldUnits: true,
    resolution: res,
  });

  state.totalSegments = count;
  state.layerStart = layerStart;
  state.layerCount = layerCount;
  state.layerEStart = layerEStart;
  state.layerETotal = layerETotal;
  state.totalE = eTotal;

  model.timeline = { object: new LineSegments2(geometry, material), geometry, material, count };
  model.timeline.object.frustumCulled = false;
  model.materials.push(material);
}

/* ------------------------------------------------------------------ *
 * Visibility and framing
 * ------------------------------------------------------------------ */

function allObjects() {
  const objects = [];
  for (const cat of CATEGORIES) {
    const fixed = model.opaque.fixed[cat];
    const thin = model.opaque.var[cat];
    if (fixed) objects.push(fixed);
    if (thin) objects.push(thin);
  }
  for (const object of model.transparent.fixed) objects.push(object);
  for (const object of model.transparent.var) objects.push(object);
  return objects;
}

function activeObjects() {
  const mode = MODES[state.modeIdx];
  const objects = [];

  if (mode === 'fixedOpaque' || mode === 'varOpaque') {
    const source = mode === 'fixedOpaque' ? model.opaque.fixed : model.opaque.var;
    for (const cat of CATEGORIES) {
      if (state.visible[cat] && source[cat]) objects.push(source[cat]);
    }
    return objects;
  }

  const list = mode === 'fixedTransparent' ? model.transparent.fixed : model.transparent.var;
  for (const object of list) {
    if (state.visible[object.userData.cat]) objects.push(object);
  }
  return objects;
}

function refreshScene() {
  for (const object of allObjects()) scene.remove(object);
  if (model.timeline) scene.remove(model.timeline.object);

  const useTimeline = model.timeline && (state.scrub || state.colorMode === 'sequence');
  if (useTimeline) {
    scene.add(model.timeline.object);
    model.timeline.geometry.instanceCount = currentCount();
  } else {
    for (const object of activeObjects()) scene.add(object);
  }
  updateLayerOrder();
}

function updateLayerOrder() {
  const count = model.layerYs.length;
  if (count === 0) return;

  const camY = camera.position.y;
  const ranked = model.layerYs
    .map((y, index) => ({ index, distance: Math.abs(camY - y) }))
    .sort((a, b) => b.distance - a.distance);

  const order = new Array(count);
  ranked.forEach((entry, rank) => { order[entry.index] = rank; });

  for (const list of [model.transparent.fixed, model.transparent.var]) {
    for (const object of list) {
      const layer = object.userData.layer;
      if (layer < 0) continue;
      object.renderOrder = order[layer];
    }
  }
}

function clearModel() {
  for (const object of allObjects()) {
    scene.remove(object);
    object.geometry.dispose();
  }
  if (model.timeline) {
    scene.remove(model.timeline.object);
    model.timeline.geometry.dispose();
    model.timeline = null;
  }
  for (const material of model.materials) material.dispose();

  model.opaque.fixed = {};
  model.opaque.var = {};
  model.transparent.fixed = [];
  model.transparent.var = [];
  model.materials = [];
  model.layerYs = [];
}

function autoFit() {
  const box = new THREE.Box3();
  for (const object of activeObjects()) box.expandByObject(object);
  if (box.isEmpty()) return;

  const centre = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const span = Math.max(size.x, size.y, size.z) || 50;

  camera.near = Math.max(0.05, span / 500);
  camera.far = Math.max(1000, span * 60);
  camera.updateProjectionMatrix();

  // Fit both axes: on a portrait phone the horizontal field of view is narrow,
  // so the vertical fit alone would push the model off both sides.
  const vFov = (camera.fov * Math.PI) / 180;
  const fitHeight = (span * 0.5) / Math.tan(vFov / 2);
  const fitWidth = (fitHeight / Math.max(0.35, camera.aspect)) * 1.15;
  // 1.16 leaves room for the layer rail and the time bar overlaying the canvas.
  const distance = Math.max(fitHeight, fitWidth) * 1.35 * 1.16;

  const direction = new THREE.Vector3(1, 0.85, 1).normalize();
  camera.position.copy(centre).addScaledVector(direction, distance);
  controls.target.copy(centre);
  controls.update();

  const gridScale = Math.min(6, Math.max(0.15, span / 110));
  grid.scale.setScalar(gridScale);
  grid.position.y = box.min.y - 0.01;
}

/* ------------------------------------------------------------------ *
 * Timeline
 * ------------------------------------------------------------------ */

function currentCount() {
  if (!state.layerCount) return 0;
  const li = Math.min(Math.max(state.layer, 0), state.layers - 1);
  const base = state.layerStart[li];
  const count = state.layerCount[li];
  return base + Math.round(state.frac * count);
}

function applyScrub() {
  if (!model.timeline) return;

  const n = currentCount();
  const wantScrub = n < state.totalSegments;

  if (wantScrub !== state.scrub) {
    state.scrub = wantScrub;
    refreshScene();
  }

  if (model.timeline && (state.scrub || state.colorMode === 'sequence')) {
    model.timeline.geometry.instanceCount = n;
  }
  updateLabels(n);
}

const fmtTime = (seconds) => {
  if (!seconds || !isFinite(seconds) || seconds <= 0) return '--';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.round(seconds % 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m ${String(s).padStart(2, '0')}s`;
};

function updateLabels(n) {
  const li = Math.min(Math.max(state.layer, 0), Math.max(state.layers - 1, 0));
  document.getElementById('layerLabel').textContent = state.layers
    ? `L ${li + 1}/${state.layers}`
    : 'L --';

  let elapsed = 0;
  if (state.totalE > 0 && state.layerEStart) {
    const within = state.layerETotal[li] * state.frac;
    elapsed = state.totalTime * ((state.layerEStart[li] + within) / state.totalE);
  }
  document.getElementById('timeElapsed').textContent = state.totalTime ? fmtTime(elapsed) : '--';
  document.getElementById('timeTotal').textContent = state.totalTime ? fmtTime(state.totalTime) : '--';

  updateSequence();
}

function syncSliders() {
  document.getElementById('layerSlider').value = String(state.layer);
  document.getElementById('timeSlider').value = String(Math.round(state.frac * 1000));
}

function setLayer(value) {
  state.layer = Math.min(Math.max(0, value), Math.max(state.layers - 1, 0));
  applyScrub();
}

function setFraction(value) {
  state.frac = Math.min(Math.max(0, value), 1);
  applyScrub();
}

function stopPlay() {
  state.playing = false;
  document.getElementById('playBtn').textContent = '▶';
}

function togglePlay() {
  if (!state.layers) return;
  if (state.playing) { stopPlay(); return; }

  if (state.layer >= state.layers - 1 && state.frac >= 1) {
    state.layer = 0;
    state.frac = 0;
    syncSliders();
  }
  state.playing = true;
  document.getElementById('playBtn').textContent = '❚❚';
}

/* ------------------------------------------------------------------ *
 * UI
 * ------------------------------------------------------------------ */

function buildSettings() {
  const modeSelect = document.getElementById('modeSelect');
  MODE_LABELS.forEach((label, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    option.textContent = label;
    modeSelect.appendChild(option);
  });
  modeSelect.value = String(state.modeIdx);

  document.getElementById('wallSelect').value = state.wallMode;

  const orderSelect = document.getElementById('orderSelect');
  for (const option of PRINT_ORDERS) {
    const element = document.createElement('option');
    element.value = option.id;
    element.textContent = option.label;
    orderSelect.appendChild(element);
  }

  const list = document.getElementById('legendList');
  for (const cat of CATEGORIES) {
    const row = document.createElement('label');
    row.className = 'cat-toggle';
    row.innerHTML =
      `<input type="checkbox" ${state.visible[cat] ? 'checked' : ''} data-cat="${cat}">` +
      `<span class="cat-swatch" style="background:#${STYLE[cat].color.toString(16).padStart(6, '0')}"></span>` +
      `<span class="cat-name">${STYLE[cat].label}</span>` +
      `<span class="cat-size" data-size="${cat}"></span>`;
    list.appendChild(row);
  }

  state.order = selectedOrder().order;
  updateOrderLabel();
}

function bindUI() {
  document.getElementById('layerSlider').addEventListener('input', (event) => {
    stopPlay();
    state.layer = parseInt(event.target.value, 10) || 0;
    applyScrub();
  });

  document.getElementById('timeSlider').addEventListener('input', (event) => {
    stopPlay();
    state.frac = (parseInt(event.target.value, 10) || 0) / 1000;
    applyScrub();
  });

  document.getElementById('playBtn').addEventListener('click', togglePlay);

  document.getElementById('modeSelect').addEventListener('change', (event) => {
    state.modeIdx = parseInt(event.target.value, 10) || 0;
    refreshScene();
    autoFit();
  });

  document.getElementById('colorSelect').addEventListener('change', (event) => {
    state.colorMode = event.target.value;
    rebuildTimeline(); // colours are baked into the timeline geometry
  });

  document.getElementById('wallSelect').addEventListener('change', async (event) => {
    state.wallMode = event.target.value;
    if (!state.parsedText) return;
    await loadText(state.parsedText, state.fileName);
    const counts = groupCounts();
    showToast(`WALLS · ${state.wallMode.toUpperCase()} · INNER ${counts.inner} SEGMENTS`);
  });

  document.getElementById('orderSelect').addEventListener('change', () => {
    const option = selectedOrder();
    state.order = option.order;

    // Structure colours look identical whatever the order, so switch to the
    // sequence ramp — otherwise the change is invisible on a complete model.
    if (state.colorMode !== 'sequence') {
      state.colorMode = 'sequence';
      document.getElementById('colorSelect').value = 'sequence';
    }

    rebuildTimeline();
    updateOrderLabel();

    const counts = groupCounts();
    const missing = option.order.filter((group) => counts[group] === 0);
    const requested = option.order.map((g) => g.toUpperCase()).join(' → ');
    showToast('ORDER · ' + requested + (missing.length ? ' · NO ' + missing.map((m) => m.toUpperCase()).join('/') : ''));
  });

  document.getElementById('legendList').addEventListener('change', (event) => {
    const cat = event.target.dataset && event.target.dataset.cat;
    if (!cat) return;
    state.visible[cat] = event.target.checked;
    event.target.closest('.cat-toggle').classList.toggle('off', !event.target.checked);
    rebuildTimeline();
  });

  document.getElementById('importBtn').addEventListener('click', () => {
    document.getElementById('fileInput').click();
  });

  document.getElementById('demoBtn').addEventListener('click', () => loadDemo());
  document.getElementById('exportBtn').addEventListener('click', exportReordered);

  document.getElementById('resetViewBtn').addEventListener('click', () => {
    autoFit();
  });

  document.getElementById('fileInput').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => loadText(String(reader.result), file.name);
    reader.readAsText(file);
  });

  document.getElementById('infoBtn').addEventListener('click', () => openSheet('infoSheet'));
  document.getElementById('settingsBtn').addEventListener('click', () => openSheet('settingsSheet'));

  for (const close of document.querySelectorAll('[data-close]')) {
    close.addEventListener('click', closeSheets);
  }
  document.getElementById('scrim').addEventListener('click', closeSheets);

  window.addEventListener('resize', resize);
  if (window.ResizeObserver && container) {
    new ResizeObserver(() => resize()).observe(container);
  }
}

function openSheet(id) {
  closeSheets();
  document.getElementById(id).classList.add('open');
  document.getElementById('scrim').classList.add('open');
}

function closeSheets() {
  for (const sheet of document.querySelectorAll('.sheet')) sheet.classList.remove('open');
  document.getElementById('scrim').classList.remove('open');
}

let toastTimer = 0;
function showToast(message) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 2400);
}

function selectedOrder() {
  const select = document.getElementById('orderSelect');
  return PRINT_ORDERS[select.selectedIndex] || PRINT_ORDERS[0];
}

/** Groups that actually contain segments in this model. */
function groupCounts() {
  const counts = state.parsedResult ? state.parsedResult.stats.counts : null;
  if (!counts) return { outer: 0, inner: 0, infill: 0 };
  return {
    outer: counts.outer,
    inner: counts.inner,
    infill: counts.top + counts.bottom + counts.infill,
  };
}

function updateOrderLabel() {
  const option = selectedOrder();
  const counts = groupCounts();
  const missing = option.order.filter((group) => counts[group] === 0);

  // The chip echoes the chosen order verbatim (so it always matches the select)
  // and appends which of its groups this model cannot print.
  const requested = option.order.map((group) => group.toUpperCase()).join(' → ');
  const suffix = missing.length
    ? ` · ${missing.map((m) => m.toUpperCase() + ' 0').join(' ')}`
    : '';

  const element = document.getElementById('statOrder');
  if (element) {
    element.textContent = `PRINT ORDER: ${option.label}` +
      (missing.length ? `  ·  ${missing.join(', ')} group is empty (0 segments)` : '');
  }

  const chip = document.getElementById('orderChip');
  if (chip) chip.textContent = requested + suffix;

  const hint = document.getElementById('orderHint');
  if (hint) {
    const describe = (name) => (counts[name] === 0 ? `${name.toUpperCase()} 0 (SKIPPED)` : `${name.toUpperCase()} ${counts[name]}`);
    let text = `THIS MODEL: ${describe('outer')} · ${describe('inner')} · ${describe('infill')} SEGMENTS`;
    if (counts.inner === 0 && state.wallMode === 'merged') {
      text += '  —  every perimeter counts as one outer wall, so the inner group is empty. ' +
        'Switch WALLS to "Perimeters decide" to split the 2nd+ perimeters into inner walls.';
    }
    hint.textContent = text;
  }

  updateSequence();
}

/** The order this layer will actually be printed in, as readable runs. */
let lastSequenceKey = '';
function updateSequence() {
  const element = document.getElementById('statSequence');
  if (!element) return;

  const layers = state.parsedResult && state.parsedResult.layers;
  if (!layers || !layers.length) { element.textContent = 'SEQUENCE: --'; return; }

  const layerIndex = Math.min(Math.max(state.layer, 0), layers.length - 1);
  const signature = `${state.parseGeneration}|${layerIndex}|${state.order.join('>')}|${CATEGORIES.map((c) => (state.visible[c] ? 1 : 0)).join('')}`;
  if (signature === lastSequenceKey) return;
  lastSequenceKey = signature;

  const layer = layers[layerIndex];
  const indices = orderLayerSegments(layer, state.order, (name) => state.visible[name]);

  const runs = [];
  for (const i of indices) {
    const group = INDEX_TO_CATEGORY[layer.cats[i]];
    const printable = group === 'top' || group === 'bottom' ? 'infill' : group;
    if (runs.length && runs[runs.length - 1].name === printable) runs[runs.length - 1].count++;
    else runs.push({ name: printable, count: 1 });
  }

  element.textContent = `SEQUENCE L${layerIndex + 1}: ` +
    (runs.length ? runs.map((r) => `${r.name.toUpperCase()} ${r.count}`).join(' → ') : 'EMPTY');
}

/* ------------------------------------------------------------------ *
 * Stats
 * ------------------------------------------------------------------ */

function measureLengths(segments) {
  const out = {};
  for (const cat of CATEGORIES) {
    const a = segments[cat];
    if (!a) { out[cat] = 0; continue; }
    let sum = 0;
    for (let i = 0; i < a.length; i += 6) {
      const dx = a[i + 3] - a[i];
      const dy = a[i + 4] - a[i + 1];
      const dz = a[i + 5] - a[i + 2];
      sum += Math.sqrt(dx * dx + dy * dy + dz * dz);
    }
    out[cat] = sum / 1000;
  }
  return out;
}

function updateStats(result) {
  const s = result.stats;
  const set = (id, value) => {
    const element = document.getElementById(id);
    if (element) element.textContent = value;
  };

  set('statLayers', s.layers);
  set('statH', s.layerHeight.toFixed(2) + ' mm');
  set('statTotalH', s.height.toFixed(1) + ' mm');
  set('statLen', s.filament.toFixed(2) + ' m');
  set('statWeight', Math.round(s.weight) + ' g');
  set('statTime', fmtTime(s.time));

  state.totalTime = s.time || 0;

  state.lengths = measureLengths(state.segments);
  const rows = CATEGORIES.map((cat) => {
    const metres = state.lengths[cat];
    const total = Object.values(state.lengths).reduce((a, b) => a + b, 0) || 1;
    const pct = Math.round((metres / total) * 100);
    return `<div class="struct-row">
      <span class="cat-swatch" style="background:#${STYLE[cat].color.toString(16).padStart(6, '0')}"></span>
      <span class="cat-name">${STYLE[cat].label}</span>
      <span class="cat-size">${metres.toFixed(2)} m · ${pct}%</span>
    </div>`;
  }).join('');
  document.getElementById('statStruct').innerHTML = rows;

  for (const cat of CATEGORIES) {
    const element = document.querySelector(`[data-size="${cat}"]`);
    if (element) element.textContent = `${state.lengths[cat].toFixed(1)}m`;
  }

  const resolution = s.resolution;
  if (resolution) {
    const total = resolution.byComment + resolution.byGeometry + resolution.byTopology || 1;
    const pct = (n) => Math.round((n / total) * 100);
    set('statResolution',
      `SYNTAX: ${resolution.slicer.toUpperCase()} (${resolution.dialect})\n` +
      `comment ${pct(resolution.byComment)}% · geometry ${pct(resolution.byGeometry)}% · walls ${pct(resolution.byTopology)}%`);
  }

  set('perfDisplay', `PARSED IN ${s.durationMs}ms`);
  document.body.dataset.layerCount = String(s.layers);
}

/* ------------------------------------------------------------------ *
 * Loading
 * ------------------------------------------------------------------ */

function showLoader(text) {
  const loader = document.getElementById('loader');
  loader.style.display = 'block';
  loader.classList.remove('error');
  document.getElementById('loaderText').textContent = text;
  document.getElementById('progress').textContent = '0';
}

function hideLoader() {
  document.getElementById('loader').style.display = 'none';
}

function showError(message) {
  const loader = document.getElementById('loader');
  loader.style.display = 'block';
  loader.classList.add('error');
  document.getElementById('loaderText').textContent = message;
  document.getElementById('progress').textContent = '';
}

function rebuildTimeline() {
  if (!state.parsedResult) return;
  if (model.timeline) {
    scene.remove(model.timeline.object);
    model.timeline.geometry.dispose();
    model.timeline.material.dispose();
    model.timeline = null;
  }
  buildTimeline();
  refreshScene();
  applyScrub();
}

async function loadText(text, name) {
  showLoader('PARSING G-CODE...');
  await new Promise((r) => setTimeout(r, 0));

  try {
    const result = await parseGCode(text, {
      collect: true,
      wallMode: state.wallMode,
      onProgress: (f) => {
        document.getElementById('progress').textContent = String(Math.floor(f * 100));
      },
    });

    state.segments = result.segments;
    state.layerInfo = result.layerInfo;
    state.parsedResult = result;
    state.parsedText = text;
    state.fileName = name || 'print.gcode';
    state.parseGeneration++;

    state.layers = result.layerInfo.length;
    state.layer = Math.max(0, state.layers - 1);
    state.frac = 1;
    state.scrub = false;

    clearModel();
    buildModel();
    buildTimeline();

    const layerSlider = document.getElementById('layerSlider');
    layerSlider.max = String(Math.max(0, state.layers - 1));
    syncSliders();

    refreshScene();
    autoFit();
    updateStats(result);
    updateOrderLabel();
    applyScrub();
    hideLoader();

    document.title = name ? `${name} — G-code Visualiser` : 'G-code Visualiser';
  } catch (err) {
    console.error(err);
    showError('PARSE FAILED: ' + (err && err.message ? err.message : String(err)));
  }
}

async function loadFromUrl(url) {
  showLoader('DOWNLOADING G-CODE...');
  try {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const text = await response.text();
    await loadText(text, url.split('/').pop());
  } catch (err) {
    console.error(err);
    showError('COULD NOT LOAD ' + url);
  }
}

function loadDemo() {
  return loadFromUrl('samples/demo.gcode');
}

function downloadText(filename, text) {
  const blob = new Blob([text], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function exportReordered() {
  const select = document.getElementById('orderSelect');
  const option = PRINT_ORDERS[select.selectedIndex] || PRINT_ORDERS[0];

  if (!state.parsedResult || !state.parsedResult.layers) {
    showError('LOAD A G-CODE FILE BEFORE EXPORTING');
    return;
  }

  try {
    const gcode = generateReorderedGCode({
      text: state.parsedText,
      parsed: state.parsedResult,
      order: option.order,
    });
    const base = (state.fileName || 'print').replace(/\.(gcode|gco|nc|txt)$/i, '');
    const name = `${base}-${option.id}.gcode`;
    downloadText(name, gcode);
    showToast('EXPORTED · ' + name.toUpperCase() + ' · LOADED SO YOU CAN CHECK THE ORDER');

    // Show the file that was just written, so the sequence on screen is the one
    // in the download rather than the source file.
    loadText(gcode, name);
  } catch (err) {
    console.error(err);
    showError('EXPORT FAILED: ' + (err && err.message ? err.message : String(err)));
  }
}

/* ------------------------------------------------------------------ *
 * Loop
 * ------------------------------------------------------------------ */

let lastFrame = 0;
let lastTick = 0;

function animate(now = 0) {
  requestAnimationFrame(animate);

  if (state.playing && state.totalSegments > 0) {
    const dt = lastTick ? Math.min(0.1, (now - lastTick) / 1000) : 0;
    const layerSeconds = state.totalTime > 0
      ? Math.max(0.2, state.totalTime / Math.max(1, state.layers))
      : 1.5;

    state.frac += dt / layerSeconds;
    while (state.frac >= 1) {
      if (state.layer < state.layers - 1) {
        state.layer++;
        state.frac -= 1;
      } else {
        state.frac = 1;
        stopPlay();
        break;
      }
    }
    syncSliders();
    applyScrub();
  }
  lastTick = now;

  controls.update();
  renderer.render(scene, camera);

  if (now - lastFrame > 600) {
    const fps = lastFrame ? Math.round(1000 / (now - lastFrame)) : 0;
    const el = document.getElementById('fpsDisplay');
    if (el && fps > 0) el.textContent = `${fps} FPS`;
    lastFrame = now;
  }
}

init();

// Small hook for automated visual checks (tools/shot.mjs).
window.__viewer = {
  camera,
  controls,
  state,
  updateVisibility: refreshScene,
  topView() {
    const box = new THREE.Box3();
    for (const object of activeObjects()) box.expandByObject(object);
    if (box.isEmpty()) return;
    const centre = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.z);
    camera.position.set(centre.x, centre.y + span * 1.5, centre.z + 0.01);
    controls.target.copy(centre);
    controls.update();
  },
  sideView() {
    const box = new THREE.Box3();
    for (const object of activeObjects()) box.expandByObject(object);
    if (box.isEmpty()) return;
    const centre = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.z);
    camera.position.set(centre.x, centre.y + span * 0.15, centre.z + span * 1.6);
    controls.target.copy(centre);
    controls.update();
  },
  setMode(index) {
    state.modeIdx = index % MODES.length;
    document.getElementById('modeSelect').value = String(state.modeIdx);
    refreshScene();
    autoFit();
  },
  setProgress(layer, fraction) {
    state.layer = layer;
    state.frac = fraction;
    syncSliders();
    applyScrub();
  },
  timeline: () => model.timeline,
  export: exportReordered,
};

