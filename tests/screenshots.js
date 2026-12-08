// Copperdeep v0.4.0 — screenshot sweep.
// Serves the game dir over local HTTP, loads it in a headless
// browser, and captures menu + gameplay + levels 2/3 + fail states
// at 1280x720 (the README shots) plus 2560x1080 and 1080x2340
// size sweeps. CDP capture first (page.screenshot stalls under
// swiftshader at DSF 2, and canvas toDataURL is black without
// preserveDrawingBuffer).
// Run: node tests/screenshots.js
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS_DIR = path.join(os.tmpdir(), 'copperdeep-screenshots');
const DOCS_SHOTS = path.join(GAME_DIR, 'docs', 'screenshots');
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
  fs.mkdirSync(DOCS_SHOTS, { recursive: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 2,
    timezoneId: 'Asia/Bangkok',
  });
  const page = await context.newPage();
  await routeThree(page, cachedThree);
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  page.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));

  async function shot(name) {
    try {
      const cdp = await page.context().newCDPSession(page);
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(SHOTS_DIR, name), Buffer.from(data, 'base64'));
    } catch {
      await page.screenshot({ timeout: 60000, path: path.join(SHOTS_DIR, name) });
    }
    console.log('  shot ' + name);
  }

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  await page.waitForFunction(() => window.__copper.state.demo === true, null, { timeout: 60000 });
  await page.waitForTimeout(2500);
  await shot('menu-1280x720.png');

  await page.click('#btn-play', { timeout: 120000 });
  await page.waitForFunction(() => window.__copper.state.phase === 'playing', null, { timeout: 5000 });
  await page.waitForTimeout(1200);
  await shot('gameplay-1280x720.png');

  // Mid-route: throw the first switch, brake on the first grade.
  await page.evaluate(() => {
    window.__copper.act('wait');
    window.__copper.act('brake', 2, 3);
    window.__copper.act('switch', 4, 3);
  });
  await page.waitForTimeout(1200);
  await shot('gameplay-mid-1280x720.png');

  // Clear level 1 (autopilot) for the complete screen.
  await page.evaluate(() => window.__copper.autopilot(1));
  await page.waitForFunction(() => window.__copper.info().phase === 'complete', null, { timeout: 120000 });
  await page.waitForTimeout(2500); // settle: swiftshader compositor lag — a capture <~2s after a panel appears can return the pre-panel frame
  await shot('complete-1280x720.png');

  // Level 2 (heavy iron cart, depot) and level 3 (three carts).
  const l2 = await context.newPage();
  await routeThree(l2, cachedThree);
  l2.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  l2.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));
  await l2.goto(`http://127.0.0.1:${port}/?cart=2`, { waitUntil: 'commit', timeout: 90000 });
  await l2.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  await l2.waitForTimeout(1500);
  // shot() captures `page` — capture l2 via CDP directly.
  {
    const cdp = await l2.context().newCDPSession(l2);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS_DIR, 'level2-1280x720.png'), Buffer.from(data, 'base64'));
    console.log('  shot level2-1280x720.png');
  }
  await l2.close();

  const l3 = await context.newPage();
  await routeThree(l3, cachedThree);
  l3.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  l3.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));
  await l3.goto(`http://127.0.0.1:${port}/?unlock=1`, { waitUntil: 'commit', timeout: 90000 });
  await l3.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  await l3.evaluate(() => window.__copper.startLevel(3));
  await l3.waitForTimeout(1500);
  {
    const cdp = await l3.context().newCDPSession(l3);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS_DIR, 'level3-1280x720.png'), Buffer.from(data, 'base64'));
    console.log('  shot level3-1280x720.png');
  }
  // Fail state: derail on level 1.
  await l3.evaluate(() => {
    window.__copper.startLevel(1);
    window.__copper.act('wait');
    window.__copper.act('wait');
  });
  await l3.waitForTimeout(800);
  {
    const cdp = await l3.context().newCDPSession(l3);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS_DIR, 'gameover-derailed-1280x720.png'), Buffer.from(data, 'base64'));
    console.log('  shot gameover-derailed-1280x720.png');
  }
  await l3.close();

  // M4: late-game captures for the scorecard — L10 deadline pressure
  // (copper due in 1 after 6 par moves), L11 depot run, L12 long
  // haul, and the L10 'late' fail (shunt copper on her deadline
  // turn instead of braking her into the smelter).
  const l10 = await context.newPage();
  await routeThree(l10, cachedThree);
  l10.on('console', (msg) => { if (msg.type() === 'error') errors.push(`console: ${msg.text()}`); });
  l10.on('pageerror', (err) => errors.push(`pageerror: ${String(err)}`));
  await l10.goto(`http://127.0.0.1:${port}/?unlock=1`, { waitUntil: 'commit', timeout: 90000 });
  await l10.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  async function shotOn(pg, name) {
    const cdp = await pg.context().newCDPSession(pg);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS_DIR, name), Buffer.from(data, 'base64'));
    console.log('  shot ' + name);
  }
  await l10.evaluate(() => {
    window.__copper.startLevel(10);
    const s = window.__copper.solution(10);
    for (const a of s.path.slice(0, 6)) window.__copper.act(a.tool, a.x, a.y);
  });
  await l10.waitForTimeout(1200);
  await shotOn(l10, 'level10-1280x720.png');
  await l10.evaluate(() => {
    window.__copper.startLevel(11);
    const s = window.__copper.solution(11);
    for (const a of s.path.slice(0, 7)) window.__copper.act(a.tool, a.x, a.y);
  });
  await l10.waitForTimeout(1200);
  await shotOn(l10, 'level11-1280x720.png');
  await l10.evaluate(() => {
    window.__copper.startLevel(12);
    const s = window.__copper.solution(12);
    for (const a of s.path.slice(0, 9)) window.__copper.act(a.tool, a.x, a.y);
  });
  await l10.waitForTimeout(1200);
  await shotOn(l10, 'level12-1280x720.png');
  await l10.evaluate(() => {
    window.__copper.startLevel(10);
    const s = window.__copper.solution(10);
    for (const a of s.path.slice(0, 6)) window.__copper.act(a.tool, a.x, a.y);
    window.__copper.act('shunt', 6, 2); // hold copper on her deadline turn: 'late'
  });
  await l10.waitForTimeout(1200);
  await shotOn(l10, 'gameover-late-1280x720.png');
  await l10.close();

  // Size sweep: 2560x1080 menu + gameplay, 1080x2340 portrait menu.
  await page.setViewportSize({ width: 2560, height: 1080 });
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  await page.waitForFunction(() => window.__copper.state.demo === true, null, { timeout: 60000 });
  await page.waitForTimeout(2000);
  await shot('menu-2560x1080.png');
  await page.evaluate(() => window.__copper.startLevel(1));
  await page.waitForTimeout(1200);
  await shot('gameplay-2560x1080.png');

  await page.setViewportSize({ width: 1080, height: 2340 });
  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  await page.waitForFunction(() => window.__copper.state.demo === true, null, { timeout: 60000 });
  await page.waitForTimeout(2000);
  await shot('menu-1080x2340.png');

  // README shots: menu + gameplay at 1280x720.
  fs.copyFileSync(path.join(SHOTS_DIR, 'menu-1280x720.png'), path.join(DOCS_SHOTS, 'menu-1280x720.png'));
  fs.copyFileSync(path.join(SHOTS_DIR, 'gameplay-1280x720.png'), path.join(DOCS_SHOTS, 'gameplay-1280x720.png'));
  console.log('  copied menu + gameplay 1280x720 to docs/screenshots/');

  if (errors.length) {
    console.error(`screenshots: ${errors.length} console/page errors`);
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('screenshots: done, no console/page errors');
  }
} finally {
  if (browser) await browser.close();
  server.close();
}
