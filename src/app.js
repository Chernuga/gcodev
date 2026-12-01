import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { CATEGORIES, parseGCode } from './parser.js';
import { PRINT_ORDERS, generateReorderedGCode } from './reorder.js';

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
// Cap on depth-sorted draw batches. Up to this many layers are drawn one by one,
// beyond it consecutive layers are merged into bands.
const MAX_BANDS = 700;
const TRANSPARENT_OPACITY = 0.45;

let scene, camera, renderer, controls, grid;

const model = {
  opaque: { fixed: {}, var: {} },        // category -> single merged object
  transparent: { fixed: [], var: [] },   // depth-sorted list of layer/band objects
  materials: [],
  layerYs: [],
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
};

/* ------------------------------------------------------------------ *
 * Scene
 * ------------------------------------------------------------------ */

function init() {
  const container = document.getElementById('canvas-container');
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0x071014);

  const width = container.clientWidth || window.innerWidth;
  const height = container.clientHeight || window.innerHeight;

  camera = new THREE.PerspectiveCamera(45, width / height, 0.1, 20000);
  camera.position.set(160, 160, 160);

  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(width, height);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  container.appendChild(renderer.domElement);

  controls = new OrbitControls(camera, renderer.domElement);
  controls.screenSpacePanning = true;
  controls.mouseButtons = {
    LEFT: THREE.MOUSE.ROTATE,
    MIDDLE: THREE.MOUSE.PAN,
    RIGHT: THREE.MOUSE.ROTATE,
  };
  // Layer order for transparency depends only on where the camera is along Z.
  controls.addEventListener('change', updateLayerOrder);

  grid = new THREE.GridHelper(200, 40, 0x39ff14, 0x112211);
  grid.material.transparent = true;
  grid.material.opacity = 0.18;
  scene.add(grid);

  buildLegend();
  bindUI();
  animate();

  const params = new URLSearchParams(window.location.search);
  const remote = params.get('url');
  if (remote) loadFromUrl(remote);
  else if (params.has('demo')) loadDemo();
}

function buildLegend() {
  const box = document.getElementById('legend');
  box.querySelectorAll('.legend-item').forEach((n) => n.remove());

  for (const cat of CATEGORIES) {
    const item = document.createElement('div');
    item.className = 'legend-item' + (state.visible[cat] ? '' : ' disabled');
    item.dataset.cat = cat;
    item.innerHTML =
      `<span class="legend-color" style="background:#${STYLE[cat].color.toString(16).padStart(6, '0')}"></span>` +
      `<span class="legend-label">${STYLE[cat].label}</span>` +
      `<span class="legend-size"></span>`;
    item.addEventListener('click', () => {
      state.visible[cat] = !state.visible[cat];
      item.classList.toggle('disabled', !state.visible[cat]);
      updateVisibility();
    });
    box.appendChild(item);
  }

  const gridItem = document.createElement('div');
  gridItem.className = 'legend-item' + (state.visible.grid ? '' : ' disabled');
  gridItem.dataset.cat = 'grid';
  gridItem.innerHTML = `<span class="legend-color" style="background:#39ff14"></span><span class="legend-label">GRID</span><span class="legend-size"></span>`;
  gridItem.addEventListener('click', () => {
    state.visible.grid = !state.visible.grid;
    gridItem.classList.toggle('disabled', !state.visible.grid);
    grid.visible = state.visible.grid;
  });
  box.appendChild(gridItem);
}

/* ------------------------------------------------------------------ *
 * Model building
 *
 * Opaque modes: one merged geometry per category. Depth testing sorts
 * everything correctly, so no ordering work is needed.
 *
 * Transparent modes: alpha blending cannot use the depth buffer, so the
 * geometry is split per layer (or per band of layers) and each batch gets an
 * explicit renderOrder, far to near. Layers are parallel planes, so ordering
 * them by camera distance gives exact back-to-front rendering from any angle.
 * ------------------------------------------------------------------ */

function buildModel() {
  const res = new THREE.Vector2(window.innerWidth, window.innerHeight);
  const info = state.layerInfo || [];

  // --- opaque: merged per category ---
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

  // --- transparent: one batch per layer (or band) per category ---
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

  // Travel lines are not tied to a layer; draw them last.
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
 * Assigns renderOrder so the farthest layer is drawn first. Layers are stacked
 * along Y, so the distance from the camera along Y is the only thing that
 * decides their order.
 */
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
      if (layer < 0) continue; // travel keeps its fixed order
      object.renderOrder = order[layer];
    }
  }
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

function updateVisibility() {
  for (const object of allObjects()) scene.remove(object);
  for (const object of activeObjects()) scene.add(object);
  updateLayerOrder();
}

function clearModel() {
  for (const object of allObjects()) {
    scene.remove(object);
    object.geometry.dispose();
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

  camera.position.set(centre.x + span * 1.1, centre.y + span * 0.9, centre.z + span * 1.1);
  controls.target.copy(centre);
  controls.update();

  const gridScale = Math.min(6, Math.max(0.15, span / 110));
  grid.scale.setScalar(gridScale);
  grid.position.y = box.min.y - 0.01;
}

/* ------------------------------------------------------------------ *
 * Stats
 * ------------------------------------------------------------------ */

function formatTime(seconds) {
  if (!seconds || Number.isNaN(seconds)) return '--';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.round(seconds % 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m ${s}s`;
}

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
  const set = (id, value) => { document.getElementById(id).textContent = value; };

  set('statLayers', s.layers);
  set('statH', s.layerHeight.toFixed(2));
  set('statLen', s.filament.toFixed(2));
  set('statWeight', Math.round(s.weight));
  set('statTime', formatTime(s.time));

  state.lengths = measureLengths(state.segments);
  const parts = CATEGORIES
    .filter((c) => c !== 'travel')
    .map((c) => `${STYLE[c].label.split(' ')[0]} ${state.lengths[c].toFixed(2)}m`);
  set('statStruct', parts.join('  ·  '));

  for (const cat of CATEGORIES) {
    const el = document.querySelector(`.legend-item[data-cat="${cat}"] .legend-size`);
    if (el) el.textContent = `${state.lengths[cat].toFixed(1)}m`;
  }

  const perf = document.getElementById('perfDisplay');
  if (perf) perf.textContent = `PARSED IN ${s.durationMs}ms`;

  const resolution = s.resolution;
  if (resolution) {
    const total = resolution.byComment + resolution.byGeometry + resolution.byTopology || 1;
    const pct = (n) => Math.round((n / total) * 100);
    document.getElementById('statResolution').textContent =
      `SYNTAX: ${resolution.slicer.toUpperCase()} (${resolution.dialect})` +
      `  ·  COMMENT ${pct(resolution.byComment)}%` +
      `  ·  GEOMETRY ${pct(resolution.byGeometry)}%` +
      `  ·  WALLS ${pct(resolution.byTopology)}%`;
  }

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

async function loadText(text, name) {
  showLoader('PARSING G-CODE...');
  await new Promise((r) => setTimeout(r, 0)); // let the loader paint

  try {
    const result = await parseGCode(text, {
      collect: true,
      onProgress: (f) => {
        document.getElementById('progress').textContent = String(Math.floor(f * 100));
      },
    });

    state.segments = result.segments;
    state.layerInfo = result.layerInfo;
    state.parsedResult = result;
    state.parsedText = text;
    state.fileName = name || 'print.gcode';
    clearModel();
    buildModel();
    updateVisibility();
    autoFit();
    updateStats(result);
    hideLoader();

    if (name) document.title = `${name} — G-code Visualiser`;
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
    downloadText(`${base}-${option.id}.gcode`, gcode);
  } catch (err) {
    console.error(err);
    showError('EXPORT FAILED: ' + (err && err.message ? err.message : String(err)));
  }
}

/* ------------------------------------------------------------------ *
 * UI
 * ------------------------------------------------------------------ */

function bindUI() {
  document.getElementById('importBtn').addEventListener('click', () => {
    document.getElementById('fileInput').click();
  });

  document.getElementById('demoBtn').addEventListener('click', () => loadDemo());

  const orderSelect = document.getElementById('orderSelect');
  for (const option of PRINT_ORDERS) {
    const element = document.createElement('option');
    element.value = option.id;
    element.textContent = option.label;
    orderSelect.appendChild(element);
  }
  document.getElementById('exportBtn').addEventListener('click', exportReordered);

  document.getElementById('fileInput').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => loadText(String(reader.result), file.name);
    reader.readAsText(file);
  });

  document.getElementById('modeToggle').addEventListener('click', (event) => {
    state.modeIdx = (state.modeIdx + 1) % MODES.length;
    event.currentTarget.textContent = `MODE: ${MODE_LABELS[state.modeIdx]}`;
    updateVisibility();
    autoFit();
  });

  let pasteTimer = 0;
  document.getElementById('gcodeInput').addEventListener('input', (event) => {
    const text = event.target.value;
    if (text.length < 200) return;
    clearTimeout(pasteTimer);
    pasteTimer = setTimeout(() => loadText(text, 'pasted.gcode'), 500);
  });

  window.addEventListener('resize', () => {
    const container = document.getElementById('canvas-container');
    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    for (const material of model.materials) {
      if (material.resolution) material.resolution.set(w, h);
    }
  });
}

/* ------------------------------------------------------------------ *
 * Render loop
 * ------------------------------------------------------------------ */

let lastFrame = 0;
function animate(now = 0) {
  requestAnimationFrame(animate);
  controls.update();
  renderer.render(scene, camera);

  if (now - lastFrame > 500) {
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
  updateVisibility,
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
  bottomView() {
    const box = new THREE.Box3();
    for (const object of activeObjects()) box.expandByObject(object);
    if (box.isEmpty()) return;
    const centre = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.z);
    camera.position.set(centre.x, centre.y - span * 1.5, centre.z + 0.01);
    controls.target.copy(centre);
    controls.update();
  },
  hideTravel() {
    state.visible.travel = false;
    updateVisibility();
  },
  setMode(index) {
    state.modeIdx = index % MODES.length;
    document.getElementById('modeToggle').textContent = `MODE: ${MODE_LABELS[state.modeIdx]}`;
    updateVisibility();
    autoFit();
  },
  export: exportReordered,
  transparentMode() {
    this.setMode(1);
  },
};


