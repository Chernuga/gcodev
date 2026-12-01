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

const PORT = 9333 + Math.floor(Math.random() * 200);
const profile = mkdtempSync(join(tmpdir(), 'edge-shot-'));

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
    '--window-size=1440,900',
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

const shot = await send('Page.captureScreenshot', { format: 'png' });
writeFileSync(outFile, Buffer.from(shot.data, 'base64'));

const diag = await send('Runtime.evaluate', {
  expression: `JSON.stringify({
    layers: document.body.dataset.layerCount || null,
    perf: (document.getElementById('perfDisplay')||{}).textContent,
    loader: (document.getElementById('loaderText')||{}).textContent,
    loaderVisible: (document.getElementById('loader')||{}).style?.display,
    stats: (document.getElementById('statStruct')||{}).textContent,
    legend: [...document.querySelectorAll('.legend-item')].map(n => n.textContent.trim()),
    resolution: (document.getElementById('statResolution')||{}).textContent || null,
    orders: (document.getElementById('orderSelect')||{}).options ? document.getElementById('orderSelect').options.length : null
  })`,
  returnByValue: true,
});

console.log('ready=' + ready);
console.log(diag.result?.value);
if (events.length) console.log(events.slice(0, 10).join('\n'));

ws.close();
child.kill();
process.exit(0);
