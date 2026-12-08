// Copperdeep v0.4.0 — M4 targeted probe (m4-probe).
// Verifies the M4 depth-systems unlock and the stale-denial fix
// with REAL mouse input (the render check's DOM clicks cannot see
// the window-level pointerdown bug):
//   1. menu version is v0.4.0; MOMENTUM / ORDERS chips are unlocked
//      (no `locked` class, no `?` prefix)
//   2. a real mouse click on an UNPICKED tool button spends NO turn
//      and shows NO denial toast (M4: onPointerDown is canvas-only —
//      before the fix the window-level listener raycast the click
//      onto the board and fired a stray act/denial, the stale toast
//      seen live in M2/M3)
//   3. the order board counts turns left ("due in N") and marks an
//      order urgent inside 3 turns (L2 iron: due in 3 at turn 9)
//   4. the brakes gauge marks a cart WORN when her wear cannot pay
//      one more pull (L2 iron: 0 wear after two heavy brakes)
// Run AFTER the full render check: node tests/m4-probe.js
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
    try { const st = fs.statSync(candidate); if (st.size > 100000) return candidate; } catch { /* next */ }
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
    try { if (fs.statSync(cacheFile).size >= 100) continue; } catch { /* fetch below */ }
    await new Promise((resolve, reject) => {
      execFile('curl', ['-s', '-o', cacheFile, `https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/${rel}`], (err) => (err ? reject(err) : resolve()));
    });
  }
  await page.route('https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/**', async (route) => {
    const url = route.request().url();
    const rel = url.split('/examples/jsm/')[1];
    const cacheFile = path.join(addonCacheDir, rel.replaceAll('/', '__'));
    try { const st = fs.statSync(cacheFile); if (st.size < 100) throw new Error('stale cache'); } catch {
      await new Promise((resolve, reject) => {
        execFile('curl', ['-s', '-o', cacheFile, url], (err) => (err ? reject(err) : resolve()));
      });
    }
    await route.fulfill({ path: cacheFile, contentType: 'text/javascript' });
  });
}

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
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
  const candidates = ['../node_modules/playwright-core', '../../harborlight/node_modules/playwright-core'];
  for (const c of candidates) {
    try { return require(fileURLToPath(new URL(c, import.meta.url))); } catch { /* try next */ }
  }
  throw new Error('playwright-core not found');
}

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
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

const { chromium } = loadPlaywright();
let browser;
try {
  const cachedThree = await fetchThreeModule();
  const executablePath = findHeadlessShell();
  browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'],
  });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 2,
    timezoneId: 'Asia/Bangkok',
  });
  const page = await context.newPage();
  page.on('console', (m) => { if (m.type() === 'error') console.error('  console error:', m.text()); });
  page.on('pageerror', (e) => console.error('  page error:', e.message));
  await routeThree(page, cachedThree);
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'commit', timeout: 90000 });
  await page.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  await page.waitForFunction(() => window.__copper.state.demo === true, null, { timeout: 60000 });

  // 1. Menu version + unlocked chips + hook pars (re-verifies the two
  // render-check FAILs that were stale test expectations, not game bugs).
  const menuText = await page.evaluate(() => document.getElementById('menu').textContent);
  check('menu shows the game version v0.4.0', /Copperdeep v0\.4\.0/.test(menuText), menuText.slice(0, 200));
  check('hook certifies 12 levels, pars 7,10,10,11..21, budgets par+3', await page.evaluate(() => {
    const bs = window.__copper.levels();
    if (bs.length !== 12) return false;
    const want = [7, 10, 10, 11, 12, 13, 14, 15, 16, 18, 19, 21];
    if (!bs.every((b, i) => b.par === want[i])) return false;
    return bs.every((b) => b.budget === b.par + 3);
  }));

  await page.click('#btn-play', { timeout: 120000 });
  await page.waitForFunction(() => window.__copper.info().phase === 'playing', null, { timeout: 10000 });
  check('M4 chips are unlocked (MOMENTUM / ORDERS, no locked class, no ?)', await page.evaluate(() => {
    const m = document.getElementById('chip-momentum');
    const o = document.getElementById('chip-orders');
    return m.textContent.trim() === 'MOMENTUM' && o.textContent.trim() === 'ORDERS'
      && !m.classList.contains('locked') && !o.classList.contains('locked');
  }));

  // 2. Real mouse clicks on UNPICKED tool buttons: no turn spent,
  // no denial toast. (SWITCH is picked by default; BRAKE is not.)
  // Wait out the level-start name toast first ("First Seam", 2s) —
  // the probe asserts the toast stays hidden across the clicks.
  await page.waitForFunction(() => document.getElementById('hud-toast').classList.contains('hidden'), null, { timeout: 8000 });
  const beforeClicks = await page.evaluate(() => ({
    turn: window.__copper.info().turn,
    tool: window.__copper.info().tool,
    toastHidden: document.getElementById('hud-toast').classList.contains('hidden'),
  }));
  await page.click('#tool-brake', { timeout: 120000 });
  await page.waitForTimeout(300);
  const afterBrakeClick = await page.evaluate(() => ({
    turn: window.__copper.info().turn,
    tool: window.__copper.info().tool,
    toastHidden: document.getElementById('hud-toast').classList.contains('hidden'),
    toast: document.getElementById('hud-toast').textContent,
  }));
  check('real mouse click on unpicked BRAKE spends no turn, shows no denial',
    beforeClicks.turn === 0 && beforeClicks.toastHidden
    && afterBrakeClick.turn === 0 && afterBrakeClick.tool === 'brake' && afterBrakeClick.toastHidden,
    JSON.stringify({ beforeClicks, afterBrakeClick }));
  await page.click('#tool-switch', { timeout: 120000 });
  await page.waitForTimeout(300);
  const afterSwitchClick = await page.evaluate(() => ({
    turn: window.__copper.info().turn,
    tool: window.__copper.info().tool,
    toastHidden: document.getElementById('hud-toast').classList.contains('hidden'),
    toast: document.getElementById('hud-toast').textContent,
  }));
  check('real mouse click on unpicked SWITCH spends no turn, shows no denial',
    afterSwitchClick.turn === 0 && afterSwitchClick.tool === 'switch' && afterSwitchClick.toastHidden,
    JSON.stringify(afterSwitchClick));

  // 3. Worn brakes: L2 iron spends her 4 wear on two heavy pulls
  // (moves 4 and 7 of the par route) and is still at sea at turn 7
  // — the gauge must read WORN before the depot services her.
  const worn = await page.evaluate(() => {
    window.__copper.startLevel(2);
    const s = window.__copper.solution(2);
    for (const a of s.path.slice(0, 7)) window.__copper.act(a.tool, a.x, a.y);
    const wearText = document.getElementById('hud-wear-pips').textContent;
    const entry = document.querySelector('#hud-wear-pips .cart-entry');
    return {
      turn: window.__copper.info().turn,
      phase: window.__copper.info().phase,
      wear: window.__copper.info().carts[0].wear,
      delivered: window.__copper.info().carts[0].delivered,
      wearText,
      worn: entry ? entry.classList.contains('worn') : false,
    };
  });
  check('brakes gauge marks the cart WORN at 0 wear while still at sea (L2 iron after two heavy pulls)',
    worn.turn === 7 && worn.phase === 'playing' && worn.wear === 0 && !worn.delivered
    && /Iron 0\/4 · worn/.test(worn.wearText) && worn.worn,
    JSON.stringify(worn));

  // 4. Order board urgency: L2 iron owes turn 12; after 9 par moves
  // she is due in 3 and the entry reads urgent.
  const urgency = await page.evaluate(() => {
    const s = window.__copper.solution(2);
    for (const a of s.path.slice(7, 9)) window.__copper.act(a.tool, a.x, a.y);
    const orders = document.getElementById('hud-carts-pips').textContent;
    const entry = document.querySelector('#hud-carts-pips .cart-entry');
    return {
      turn: window.__copper.info().turn,
      phase: window.__copper.info().phase,
      orders,
      urgent: entry ? entry.classList.contains('urgent') : false,
    };
  });
  check('order board counts turns left and marks due-in-3 urgent (L2 iron at turn 9)',
    urgency.turn === 9 && urgency.phase === 'playing'
    && /Iron due in 3/.test(urgency.orders) && urgency.urgent,
    JSON.stringify(urgency));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}

console.log(`\nm4-probe: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
