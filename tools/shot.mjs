/**
 * Screenshot a page through the Chrome DevTools Protocol.
 * Usage: node tools/shot.mjs <url> <out.png> [waitForSelectorExpr]
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const EDGE = process.env.EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const url = process.argv[2];
const outFile = process.argv[3] || 'shot.png';
const readyExpr = process.argv[4] || "document.body.dataset.layerCount || ''";
const preShot = process.argv[5] || '';
const viewport = process.argv[6] || '';
const vp = viewport ? (([w, h]) => ({ width: w, height: h }))(viewport.split('x').map(Number)) : null;

const PORT = 9333 + Math.floor(Math.random() * 200);
const profile = mkdtempSync(join(tmpdir(), 'edge-shot-'));
const windowSize = viewport ? viewport.replace('x', ',') : '1440,900';

const child = spawn(
  EDGE,
  [
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${profile}`,
    '--headless=new',
    '--disable-gpu',
    '--enable-unsafe-swiftshader',
    '--use-angle=swiftshader',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--window-size=' + windowSize,
    'about:blank',
  ],
  { stdio: 'ignore' },
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function targetUrl() {
  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await response.json();
      const page = list.find((t) => t.type === 'page');
      if (page && page.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
    } catch { /* browser not up yet */ }
    await sleep(150);
  }
  throw new Error('DevTools endpoint never came up');
}

const ws = new WebSocket(await targetUrl());
const pending = new Map();
const events = [];
let nextId = 1;

ws.addEventListener('message', (event) => {
  const msg = JSON.parse(event.data);
  if (msg.id && pending.has(msg.id)) {
    const entry = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) entry.reject(new Error(msg.error.message));
    else entry.resolve(msg.result);
    return;
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    events.push('EXCEPTION: ' + (msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text));
  }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    events.push('CONSOLE: ' + msg.params.args.map((a) => a.value ?? a.description ?? '').join(' '));
  }
});

function send(method, params = {}) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

await new Promise((resolve, reject) => {
  ws.addEventListener('open', resolve);
  ws.addEventListener('error', reject);
});

await send('Page.enable');
await send('Runtime.enable');

if (vp) {
  await send('Emulation.setDeviceMetricsOverride', {
    width: vp.width,
    height: vp.height,
    deviceScaleFactor: 1,
    mobile: true,
  });
}

await send('Page.navigate', { url });

let ready = false;
let lastValue = '';
for (let i = 0; i < 160; i++) {
  const result = await send('Runtime.evaluate', { expression: readyExpr, returnByValue: true });
  lastValue = String(result.result?.value ?? '');
  if (lastValue && lastValue !== 'undefined') { ready = true; break; }
  await sleep(150);
}

await sleep(1500); // let a few frames render

if (preShot) {
  const applied = await send('Runtime.evaluate', { expression: preShot, returnByValue: true, awaitPromise: true });
  if (applied.exceptionDetails) {
    const details = applied.exceptionDetails;
    console.log('preShot failed: ' + (details.exception?.description || details.text));
  }
  await sleep(900);
}

const shot = await send('Page.captureScreenshot', vp
  ? {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: vp.width, height: vp.height, scale: 1 },
    }
  : { format: 'png' });
writeFileSync(outFile, Buffer.from(shot.data, 'base64'));

const diag = await send('Runtime.evaluate', {
  expression: `JSON.stringify({
    layers: document.body.dataset.layerCount || null,
    perf: (document.getElementById('perfDisplay')||{}).textContent,
    loader: (document.getElementById('loaderText')||{}).textContent,
    loaderVisible: (document.getElementById('loader')||{}).style?.display,
    stats: (document.getElementById('statStruct')||{}).textContent,
    legend: [...document.querySelectorAll('.cat-toggle .cat-name')].map(n => n.textContent.trim()),
    resolution: (document.getElementById('statResolution')||{}).textContent || null,
    orders: (document.getElementById('orderSelect')||{}).options ? document.getElementById('orderSelect').options.length : null,
    layerLabel: (document.getElementById('layerLabel')||{}).textContent || null,
    elapsed: (document.getElementById('timeElapsed')||{}).textContent || null,
    sheetOpen: !!document.querySelector('.sheet.open'),
    order: window.__viewer && window.__viewer.state.order ? window.__viewer.state.order.join('>') : null,
    colorMode: window.__viewer ? window.__viewer.state.colorMode : null,
    timeline: (() => {
      const t = window.__viewer && window.__viewer.timeline && window.__viewer.timeline();
      return t ? { count: t.count, instanceCount: t.geometry.instanceCount } : null;
    })(),
    catHist: (() => {
      const L = window.__viewer && window.__viewer.state.parsedResult && window.__viewer.state.parsedResult.layers[2];
      if (!L) return null;
      const h = {};
      for (const c of L.cats) h[c] = (h[c] || 0) + 1;
      return h;
    })(),
    firstColors: (() => {
      const t = window.__viewer && window.__viewer.timeline && window.__viewer.timeline();
      if (!t) return null;
      const attr = t.geometry.attributes.instanceColorStart;
      const arr = attr && attr.data ? attr.data.array : null;
      return arr ? Array.from(arr.slice(0, 18)).map((v) => Math.round(v * 100) / 100) : null;
    })(),
    canvas: (() => { const c = document.querySelector('#canvas-container canvas'); return c ? [c.clientWidth, c.clientHeight] : null; })()
  })`,
  returnByValue: true,
});

console.log('ready=' + ready);
console.log(diag.result?.value);
if (events.length) console.log(events.slice(0, 10).join('\n'));

ws.close();
child.kill();
process.exit(0);

