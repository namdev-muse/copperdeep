// Copperdeep v0.3.0 — M3 targeted probe (m3-probe).
// Re-verifies the four render-check FAILs that were harness issues,
// not game bugs, after the fixes in tests/render-check.js:
//   1. menu version regex was still v0.2.0 (stale test)
//   2. the denial-toast-on-tool-switch probe reset the level and broke
//      the next check's turn-1 assumption (test sequencing)
//   3. the ore-pile waitForFunction (8s) was too short for swiftshader
//      frame rates — the pile grows per rAF frame, and one frame after
//      the audit measured 0.44 (fixed timeout: 30s)
//   4. the pause-focus check read activeElement in the same tick as
//      the visibility flip, but focus lands on a 30ms timer (race)
// Run AFTER the full render check: node tests/m3-probe.js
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

  // 1. Menu version (render-check line 221, fixed regex).
  const menuText = await page.evaluate(() => document.getElementById('menu').textContent);
  check('menu shows the game version v0.3.0 (live version verifiable by eye)', /Copperdeep v0\.3\.0/.test(menuText), menuText.slice(0, 200));

  // Play into level 1 (same path as the render check's Play click).
  await page.click('#btn-play', { timeout: 120000 });
  await page.waitForFunction(() => window.__copper.info().phase === 'playing', null, { timeout: 10000 });

  // 2. Denial toast clears on tool switch, and the following
  // denied-brake check sees turn 1 (the sequencing the probe broke).
  const toastAfterToolSwitch = await page.evaluate(() => {
    window.__copper.startLevel(1); // fresh run, turn 0
    window.__copper.act('switch', 2, 2); // denied — toast shows
    const shown = !document.getElementById('hud-toast').classList.contains('hidden');
    window.__copper.setTool('brake'); // picking another tool moves on
    const hidden = document.getElementById('hud-toast').classList.contains('hidden');
    window.__copper.act('wait'); // leave the run at turn 1, as the next check expects
    return { shown, hidden };
  });
  check('picking another tool clears the denial toast at once (M2 stale-denial hardening)', toastAfterToolSwitch.shown && toastAfterToolSwitch.hidden, JSON.stringify(toastAfterToolSwitch));
  const deniedBrake = await page.evaluate(() => {
    window.__copper.act('brake', 1, 1); // open ground — no cart there
    return { turn: window.__copper.info().turn, toast: document.getElementById('hud-toast').textContent, lastDenied: window.__copper.feel().lastDenied };
  });
  check('braking an empty cell is denied with a named reason', deniedBrake.turn === 1 && deniedBrake.lastDenied === 'nocart' && /No cart/i.test(deniedBrake.toast), JSON.stringify(deniedBrake));

  // 2b. Pause focuses Resume (render-check race: focus lands on a
  // 30ms timer, so wait for it instead of reading in the same tick).
  await page.keyboard.press('KeyP');
  await page.waitForFunction(() => !document.getElementById('pause').classList.contains('hidden'), null, { timeout: 5000 });
  const resumeFocused = await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'btn-resume', null, { timeout: 5000 })
    .then(() => true).catch(() => false);
  check('pause screen focuses Resume first (no trapped keyboard)', resumeFocused);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.getElementById('pause').classList.contains('hidden'), null, { timeout: 5000 });

  // 3. Ore pile grows (render-check audit, 30s timeout).
  await page.evaluate(() => {
    window.__copper.startLevel(1);
    const s = window.__copper.solution(1);
    for (const a of s.path) window.__copper.act(a.tool, a.x, a.y);
  });
  const pileGrown = await page.waitForFunction(() => window.__copper.feel().orePiles[0] > 0.5, null, { timeout: 30000 })
    .then(() => true).catch(() => false);
  check('ore pile grows at the smelter on delivery (world shows progress)', pileGrown, JSON.stringify(await page.evaluate(() => window.__copper.feel().orePiles)));
} finally {
  if (browser) await browser.close().catch(() => {});
  server.close();
}

console.log(`\nm3-probe: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
