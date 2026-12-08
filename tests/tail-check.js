// Copperdeep v0.2.0 — tail check: the short deep-link / a11y /
// portrait / HUD-overflow tail of render-check.js, split out so
// it runs in ~5 minutes on its own. (The full render-check's long
// swiftshader session kept getting killed externally, so the tail
// proves in isolation what it covers: deep links, a11y toggles,
// portrait fit, HUD overflow at 1280x720.)
// Run: node tests/tail-check.js
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS_DIR = path.join(os.tmpdir(), 'copperdeep-tail-check');
const THREE_URL = 'https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.module.js';
const THREE_CACHE = path.join(os.tmpdir(), 'copperdeep-three-0.160.0.module.js');
const THREE_CACHE_FALLBACKS = [
  path.join(os.tmpdir(), 'harborlight-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'millwright-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'emberline-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'knight-vigil-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'cinder-reef-three-0.160.0.module.js'),
  path.join(os.tmpdir(), 'tidebound-foundry-three-0.160.0.module.js'),
];
async function fetchThreeModule() {
  for (const candidate of [THREE_CACHE, ...THREE_CACHE_FALLBACKS]) {
    try {
      const st = fs.statSync(candidate);
      if (st.size > 100000) return candidate;
    } catch { /* not cached yet */ }
  }
  await new Promise((resolve, reject) => {
    execFile('curl', ['-s', '-o', THREE_CACHE, THREE_URL], (err) => (err ? reject(err) : resolve()));
  });
  const st = fs.statSync(THREE_CACHE);
  if (st.size < 100000) throw new Error('downloaded Three.js module is unexpectedly small');
  return THREE_CACHE;
}
async function routeThree(page, cached) {
  await page.route(THREE_URL, (route) => route.fulfill({ path: cached, contentType: 'text/javascript' }));
  const addonCacheDir = path.join(os.tmpdir(), 'copperdeep-three-addons');
  fs.mkdirSync(addonCacheDir, { recursive: true });
  const ADDONS = [
    'postprocessing/EffectComposer.js', 'postprocessing/RenderPass.js',
    'postprocessing/UnrealBloomPass.js', 'postprocessing/OutputPass.js',
    'postprocessing/ShaderPass.js', 'postprocessing/MaskPass.js',
    'postprocessing/Pass.js', 'shaders/CopyShader.js',
    'shaders/LuminosityHighPassShader.js', 'shaders/OutputShader.js',
    'environments/RoomEnvironment.js',
  ];
  for (const rel of ADDONS) {
    const cacheFile = path.join(addonCacheDir, rel.replaceAll('/', '__'));
    try {
      if (fs.statSync(cacheFile).size >= 100) continue;
    } catch { /* fetch below */ }
    await new Promise((resolve, reject) => {
      execFile('curl', ['-s', '-o', cacheFile, `https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/${rel}`], (err) => (err ? reject(err) : resolve()));
    });
  }
  await page.route('https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/**', async (route) => {
    const url = route.request().url();
    const rel = url.split('/examples/jsm/')[1];
    const cacheFile = path.join(addonCacheDir, rel.replaceAll('/', '__'));
    try {
      const st = fs.statSync(cacheFile);
      if (st.size < 100) throw new Error('stale cache');
    } catch {
      await new Promise((resolve, reject) => {
        execFile('curl', ['-s', '-o', cacheFile, url], (err) => (err ? reject(err) : resolve()));
      });
    }
    await route.fulfill({ path: cacheFile, contentType: 'text/javascript' });
  });
}

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};
function findHeadlessShell() {
  const base = path.join(os.homedir(), '.cache', 'ms-playwright');
  try {
    for (const entry of fs.readdirSync(base)) {
      const candidate = path.join(base, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch { /* cache dir missing */ }
  return null;
}
function loadPlaywright() {
  const require = createRequire(import.meta.url);
  const candidates = [
    '../node_modules/playwright-core',
    '../../harborlight/node_modules/playwright-core',
  ];
  for (const c of candidates) {
    try { return require(fileURLToPath(new URL(c, import.meta.url))); } catch { /* try next */ }
  }
  throw new Error('playwright-core not found (looked in copperdeep and harborlight node_modules)');
}

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}
async function shot(page, name) {
  try {
    const cdp = await page.context().newCDPSession(page);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS_DIR, name), Buffer.from(data, 'base64'));
    return;
  } catch (err) {
    console.log(`  (CDP screenshot ${name} failed — falling back to page.screenshot)`);
  }
  await page.screenshot({ timeout: 60000, path: path.join(SHOTS_DIR, name) });
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  const file = path.join(GAME_DIR, urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(GAME_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;

const { chromium, firefox } = loadPlaywright();
const PW_BROWSER = process.env.PW_BROWSER || 'chromium';
const errors = [];
let browser;
try {
  const cachedThree = await fetchThreeModule();
  if (PW_BROWSER === 'firefox') {
    browser = await firefox.launch({ args: ['--no-sandbox'] });
  } else {
    const executablePath = findHeadlessShell();
    browser = await chromium.launch({
      ...(executablePath ? { executablePath } : {}),
      args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
    });
  }
  fs.mkdirSync(SHOTS_DIR, { recursive: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 2,
    timezoneId: 'Asia/Bangkok',
  });
  const page = await context.newPage();
  await routeThree(page, cachedThree);
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    if (msg.text().includes('InvalidStateError: Navigated away from page')) return;
    errors.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));

  const fresh = async (url) => {
    const p2 = await context.newPage();
    await routeThree(p2, cachedThree);
    p2.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      errors.push(`console: ${msg.text()}`);
    });
    p2.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));
    await p2.goto(url, { waitUntil: 'commit', timeout: 90000 });
    await p2.waitForFunction(() => window.__copper, null, { timeout: 60000 });
    return p2;
  };

  // Deep links (fresh page, URL param only — NOT in the player UI).
  // A fresh save locks level 2, and the deep link respects the lock
  // unless ?unlock=1 rides along — so the playtest path from a
  // fresh save is ?cart=2&unlock=1.
  const cart2 = await fresh(`http://127.0.0.1:${port}/?cart=2&unlock=1`);
  check('deep link ?cart=2&unlock=1 opens level 2 from a fresh save', await cart2.evaluate(() => window.__copper.info().levelId === 2));
  check('level 2 plays with the heavy iron cart (wear 4/4, due 12)', await cart2.evaluate(() => {
    const i = window.__copper.info();
    return i.carts.length === 1 && i.carts[0].ore === 'iron' && i.carts[0].wear === 4 && i.carts[0].deadline === 12;
  }));
  await cart2.evaluate(() => window.__copper.setTool('switch'));
  await cart2.waitForFunction(() => window.__copper.feel().trauma === 0, null, { timeout: 20000 }).catch(() => {});
  const click2 = await cart2.evaluate(() => window.__copper.cellScreen(9, 3));
  await cart2.mouse.click(click2.x, click2.y);
  await cart2.waitForFunction(() => window.__copper.info().turn === 1, null, { timeout: 15000 });
  check('real click flips the second switch on level 2 (turn spent)', await cart2.evaluate(() => window.__copper.info().switches.find((s) => s.x === 9 && s.y === 3).state === 'A'));
  await shot(cart2, 'level2-1280x720.png');
  await cart2.close();
  const unlock = await fresh(`http://127.0.0.1:${port}/?unlock=1`);
  check('deep link ?unlock=1 unlocks all 12 levels', await unlock.evaluate(() => window.__copper.save.unlocked === 12));
  await unlock.evaluate(() => window.__copper.startLevel(3));
  check('level 3 shows 3 carts (9 wear pips) and a 3-cart order board', await unlock.evaluate(() => {
    const pips = document.querySelectorAll('#hud-wear-pips .wear-pip').length;
    const entries = document.querySelectorAll('#hud-carts-pips .cart-entry').length;
    return pips === 9 && entries === 3;
  }), await unlock.evaluate(() => JSON.stringify({ pips: document.querySelectorAll('#hud-wear-pips .wear-pip').length, entries: document.querySelectorAll('#hud-carts-pips .cart-entry').length, wear: document.getElementById('hud-wear-pips').textContent, carts: document.getElementById('hud-carts-pips').textContent })));
  await shot(unlock, 'level3-1280x720.png');
  await unlock.close();

  // Accessibility toggles: apply + persist (via the menu settings).
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  await page.waitForFunction(() => window.__copper.state.demo === true, null, { timeout: 60000 });
  await page.click('#btn-settings', { timeout: 120000 });
  await page.waitForFunction(() => !document.getElementById('settings').classList.contains('hidden'), null, { timeout: 5000 });
  await page.evaluate(() => { document.getElementById('reduce-flashing').click(); });
  check('reduce-flashing applies to the body', await page.evaluate(() => document.body.classList.contains('reduce-flashing')));
  await page.evaluate(() => { const s = document.getElementById('text-size-select'); s.value = 'large'; s.dispatchEvent(new Event('change')); });
  check('text size applies to the body', await page.evaluate(() => document.body.classList.contains('text-large')));
  check('a11y toggles persist in the save', await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('copperdeep-save-v1') || '{}');
    return saved.settings && saved.settings.reduceFlashing === true && saved.settings.textSize === 'large';
  }));
  await page.evaluate(() => { document.getElementById('reduce-flashing').click(); const s = document.getElementById('text-size-select'); s.value = 'normal'; s.dispatchEvent(new Event('change')); });

  // Portrait: the board frames and the HUD fits the viewport.
  const portrait = await context.newPage();
  await routeThree(portrait, cachedThree);
  portrait.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  portrait.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));
  await portrait.setViewportSize({ width: 500, height: 900 });
  await portrait.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'commit', timeout: 90000 });
  await portrait.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  await portrait.waitForFunction(() => window.__copper.state.demo === true, null, { timeout: 60000 });
  await portrait.waitForTimeout(1500);
  check('portrait menu fits (no horizontal scroll)', await portrait.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  check('portrait menu is legible at 500px wide (title visible)', await portrait.evaluate(() => {
    const el = document.querySelector('h1');
    if (!el) return false;
    const r = el.getBoundingClientRect();
    return r.width <= window.innerWidth && r.height > 0;
  }));
  await portrait.evaluate(() => window.__copper.startLevel(1));
  await portrait.waitForTimeout(1200);
  check('portrait HUD fits (no horizontal scroll while playing)', await portrait.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await shot(portrait, 'gameplay-portrait.png');
  await portrait.close();

  // Desktop HUD overflow: with a three-cart readout the
  // header wraps inside the viewport (eye-inspection finds).
  const wide = await context.newPage();
  await routeThree(wide, cachedThree);
  wide.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  wide.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));
  await wide.setViewportSize({ width: 1280, height: 720 });
  await wide.goto(`http://127.0.0.1:${port}/?unlock=1`, { waitUntil: 'commit', timeout: 90000 });
  await wide.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  await wide.evaluate(() => window.__copper.startLevel(3));
  await wide.waitForTimeout(1200);
  check('1280x720 HUD overflows inside the viewport (3-cart readout wraps)', await wide.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await shot(wide, 'hud-1280x720.png');
  await wide.close();

  console.log(`\ntail-check: ${passed} passed, ${failed} failed; ${errors.length} console/page errors`);
  if (errors.length) console.error(errors.join('\n'));
  if (failed > 0 || errors.length > 0) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  server.close();
}
