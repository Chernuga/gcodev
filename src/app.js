import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { LineSegmentsGeometry } from 'three/addons/lines/LineSegmentsGeometry.js';
import { LineSegments2 } from 'three/addons/lines/LineSegments2.js';
import { LineMaterial } from 'three/addons/lines/LineMaterial.js';
import { CATEGORIES, parseGCode } from './parser.js';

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

// Opaque first: it is the only mode where stacked layers read truthfully.
const MODES = ['fixedOpaque', 'fixedTransparent', 'varTransparent', 'varOpaque'];
const MODE_LABELS = ['FIXED (OPAQUE)', 'FIXED (TR)', 'VAR (TR)', 'VAR (OPAQUE)'];

let scene, camera, renderer, controls, grid;

const groups = { fixedTransparent: {}, fixedOpaque: {}, varTransparent: {}, varOpaque: {} };
const state = {
  modeIdx: 0,
  visible: {
    ...Object.fromEntries(CATEGORIES.map((c) => [c, STYLE[c].on])),
    grid: true,
  },
  segments: {},
  lengths: {},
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
 * ------------------------------------------------------------------ */

function clearModel() {
  for (const mode of MODES) {
    for (const cat of Object.keys(groups[mode])) {
      const obj = groups[mode][cat];
      scene.remove(obj);
      obj.geometry.dispose();
      obj.material.dispose();
    }
    groups[mode] = {};
  }
}

function buildModel() {
  const res = new THREE.Vector2(window.innerWidth, window.innerHeight);

  for (const cat of CATEGORIES) {
    const positions = state.segments[cat];
    if (!positions || positions.length === 0) continue;

    const style = STYLE[cat];
    const width = style.width;
    const fatGeometry = new LineSegmentsGeometry();
    fatGeometry.setPositions(positions);

    const thinGeometry = new THREE.BufferGeometry();
    thinGeometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));

    groups.fixedTransparent[cat] = new LineSegments2(
      fatGeometry,
      new LineMaterial({
        color: style.color,
        linewidth: width,
        worldUnits: true,
        transparent: true,
        opacity: 0.38,
        depthWrite: false,
        resolution: res.clone(),
      }),
    );
    groups.fixedOpaque[cat] = new LineSegments2(
      fatGeometry,
      new LineMaterial({ color: style.color, linewidth: width, worldUnits: true, resolution: res.clone() }),
    );
    groups.varTransparent[cat] = new THREE.LineSegments(
      thinGeometry,
      new THREE.LineBasicMaterial({ color: style.color, transparent: true, opacity: 0.45 }),
    );
    groups.varOpaque[cat] = new THREE.LineSegments(
      thinGeometry,
      new THREE.LineBasicMaterial({ color: style.color }),
    );
  }
}

function updateVisibility() {
  const active = MODES[state.modeIdx];
  for (const mode of MODES) {
    for (const cat of CATEGORIES) {
      const obj = groups[mode][cat];
      if (!obj) continue;
      scene.remove(obj);
      if (mode === active && state.visible[cat]) scene.add(obj);
    }
  }
}

function autoFit() {
  const box = new THREE.Box3();
  for (const cat of CATEGORIES) {
    if (!state.visible[cat]) continue;
    const obj = groups[MODES[state.modeIdx]][cat];
    if (obj) box.expandByObject(obj);
  }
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
      onProgress: (f) => {
        document.getElementById('progress').textContent = String(Math.floor(f * 100));
      },
    });

    state.segments = result.segments;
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

/* ------------------------------------------------------------------ *
 * UI
 * ------------------------------------------------------------------ */

function bindUI() {
  document.getElementById('importBtn').addEventListener('click', () => {
    document.getElementById('fileInput').click();
  });

  document.getElementById('demoBtn').addEventListener('click', () => loadDemo());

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
    for (const mode of MODES) {
      for (const cat of CATEGORIES) {
        const obj = groups[mode][cat];
        if (obj && obj.material && obj.material.resolution) obj.material.resolution.set(w, h);
      }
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
    for (const cat of CATEGORIES) {
      if (!state.visible[cat]) continue;
      const obj = groups[MODES[state.modeIdx]][cat];
      if (obj) box.expandByObject(obj);
    }
    if (box.isEmpty()) return;
    const centre = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const span = Math.max(size.x, size.z);
    camera.position.set(centre.x, centre.y + span * 1.5, centre.z + 0.01);
    controls.target.copy(centre);
    controls.update();
  },
  hideTravel() {
    state.visible.travel = false;
    updateVisibility();
  },
  setMode(index) {
    state.modeIdx = index % MODES.length;
    updateVisibility();
    autoFit();
  },
};
