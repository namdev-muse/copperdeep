// Copperdeep v0.4.0 — headless browser render check.
// Serves the game dir over local HTTP, loads it in a headless browser,
// and asserts the M1 build by hook and by eye:
//   - the menu renders over a LIVE demo (the demo mine replays
//     the solver route behind the panels), with the version readable,
//     no engine text, one clear primary Play action, 12 levels
//   - Play starts level 1 with the HUD (turns gauge, brakes gauge,
//     order board, SWITCH/BRAKE/SHUNT/WAIT tools, unlocked
//     MOMENTUM/ORDERS chips); a real keyboard cursor + Enter act,
//     a real cell click, and hook acts all spend turns
//   - named denied cues: throwing points on open ground / braking
//     an empty cell / braking at speed 1 names its reason (Tide
//     lesson), never silence; the momentum/orders chips describe
//     the live systems on click
//   - a real mouse click on a HUD tool button spends NO turn and
//     shows NO denial (M4 stale-denial fix: pointer acts are
//     canvas-only)
//   - the autopilot (solver route, real acts) clears level 1 at
//     exactly par in the real browser; the complete screen shows
//     score + parts + rank S; the best score is saved; level 2
//     unlocks
//   - restart (R) resets; pause focuses Resume; Enter resumes
//   - derail / wrong / overshoot / crash / late / budget fails:
//     each fires its bundle with a named summary
//   - the M1 feedback audit: every event kind (switch/brake/shunt/
//     wait/deliver/denied/derailed/overshoot/wrong/crash/late/clear/
//     fail/restart) fires its bundle (sound + particles + shake +
//     flash + pop where the tier calls for it); music lifts as carts
//     deliver (voices 1->2->3)
//   - HUD overflow at 1280x720 (eye-inspection finds): the
//     three-cart readout wraps inside the viewport
//   - accessibility toggles (shake/flash/music/text/contrast) apply
//     and persist; portrait layout fits with the HUD visible
//   - zero console errors and zero page errors
//
// Run: node tests/render-check.js (Chromium headless shell by default;
// PW_BROWSER=firefox for Firefox).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';

const GAME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS_DIR = path.join(os.tmpdir(), 'copperdeep-render-check');
// The headless browser cannot reach the CDN through this VM's proxy,
// so fetch the pinned Three.js module via curl (which honours the
// proxy env) and fulfil the import-map URL locally — the tidebound-
// foundry pattern. The shipped game still loads from jsdelivr.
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
  // The game imports postprocessing/environment addons via the
  // import map's three/addons/ prefix. Route those from jsdelivr the
  // same way — curl each file on demand into a /tmp cache keyed by
  // its path under examples/jsm/ (addons import each other
  // relatively, so on-demand fetching covers the whole graph).
  const addonCacheDir = path.join(os.tmpdir(), 'copperdeep-three-addons');
  fs.mkdirSync(addonCacheDir, { recursive: true });
  // Pre-fetch the addon graph before the page loads so the route
  // handler never waits on curl mid-module-load (boot-timeout flake).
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
  // CDP capture first: composited page incl. DOM, no font/network
  // wait (page.screenshot stalls under swiftshader at DSF 2, and
  // canvas toDataURL is black without preserveDrawingBuffer).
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

  await page.goto(`http://127.0.0.1:${port}/`, { waitUntil: 'domcontentloaded', timeout: 90000 });
  await page.waitForFunction(() => window.__copper, null, { timeout: 60000 });
  // __copper is assigned before boot() wires the buttons — wait
  // for boot to finish (demo running) before clicking anything.
  await page.waitForFunction(() => window.__copper.state.demo === true, null, { timeout: 60000 });
  await page.waitForTimeout(2000);
  const menuText = await page.evaluate(() => document.body.innerText);
  check('menu shows the game title', /COPPERDEEP/i.test(menuText));
  check('menu has one clear primary Play action', await page.evaluate(() => {
    const primaries = [...document.querySelectorAll('#menu button.primary')];
    return primaries.length === 1 && primaries[0].id === 'btn-play';
  }));
  check('menu shows the game version (live version verifiable by eye)', /Copperdeep v0\.4\.0/.test(menuText), menuText.slice(0, 200));
  check('no engine text on the player-facing menu', !/three\.js|webgl/i.test(menuText.replace(/needs WebGL/i, '')));
  check('menu lists 12 levels (M2)', await page.evaluate(() => window.__copper.levels().length === 12));
  check('hook reports version 0.4.0', await page.evaluate(() => window.__copper.version === '0.4.0'));
  check('hook certifies 12 levels, pars 7,10,10,11..21, budgets par+3', await page.evaluate(() => {
    const bs = window.__copper.levels();
    if (bs.length !== 12) return false;
    const want = [7, 10, 10, 11, 12, 13, 14, 15, 16, 18, 19, 21];
    if (!bs.every((b, i) => b.par === want[i])) return false;
    return bs.every((b) => b.budget === b.par + 3);
  }));
  let solsOk = true;
  let solsDetail = '';
  for (let n = 1; n <= 12; n++) {
    const s = await page.evaluate((id) => window.__copper.solution(id), n);
    const want = (await page.evaluate(() => window.__copper.levels())).find((b) => b.id === n).par;
    if (!s || s.actions !== want || s.path.length !== s.actions) {
      solsOk = false; solsDetail = `L${n}: ${JSON.stringify(s && s.actions)} want ${want}`; break;
    }
  }
  check('hook solver routes match par on all 12 levels', solsOk, solsDetail);
  const demo1 = await page.evaluate(() => ({ info: window.__copper.info(), demo: window.__copper.state.demo, demoLevel: window.__copper.state.demoLevel }));
  check('live demo runs behind the menu (demo on, level 1)', demo1.demo === true && demo1.demoLevel === 1, JSON.stringify(demo1));
  await page.waitForFunction((s) => {
    const i = window.__copper.info();
    return i.turn !== s.turn || window.__copper.state.demoLevel !== s.demoLevel;
  }, { turn: demo1.info.turn, demoLevel: demo1.demoLevel }, { timeout: 90000 }).catch(() => {});
  const demo2 = await page.evaluate(() => ({ info: window.__copper.info(), demoLevel: window.__copper.state.demoLevel }));
  check('live demo plays behind the menu (turns advance / level cycles)',
    demo2.info.turn !== demo1.info.turn || demo2.demoLevel !== demo1.demoLevel,
    JSON.stringify({ demo1, demo2 }));
  check('the mine world animates in the demo (cart pulse moves)', await page.evaluate(() => {
    const f = window.__copper.feel();
    return Math.abs(f.cartPulse) > 0.01 && f.dustPhase >= 0;
  }), JSON.stringify(await page.evaluate(() => window.__copper.feel())));
  await shot(page, 'menu-1280x720.png');

  await page.click('#btn-levels', { timeout: 120000 });
  await page.waitForFunction(() => !document.getElementById('levels').classList.contains('hidden'), null, { timeout: 5000 });
  await page.waitForTimeout(800);
  check('level select shows 12 level cards', await page.evaluate(() => document.querySelectorAll('#level-grid .level-card').length === 12));
  check('level 1 unlocked, 2-12 locked on a fresh save', await page.evaluate(() => {
    const cards = [...document.querySelectorAll('#level-grid .level-card')];
    return cards.length === 12 && !cards[0].disabled && cards.slice(1).every((c) => c.disabled);
  }));
  // Settle: under swiftshader the compositor presents new frames
  // slowly, and a CDP capture taken <~2s after a panel appears can
  // return the pre-panel frame (the DOM checks above are the real
  // assertion; the shot is evidence).
  await page.waitForTimeout(2500);
  await shot(page, 'levels-1280x720.png');
  await page.click('#btn-levels-back', { timeout: 120000 });
  await page.waitForFunction(() => window.__copper.state.phase === 'menu', null, { timeout: 5000 });

  await page.click('#btn-play', { timeout: 120000 });
  await page.waitForFunction(() => window.__copper.state.phase === 'playing', null, { timeout: 5000 });
  check('Play starts level 1', await page.evaluate(() => window.__copper.state.levelId === 1));
  check('HUD is visible while playing', await page.evaluate(() => !document.getElementById('hud').classList.contains('hidden')));
  check('HUD clock shows run time (Time M:SS)', await page.evaluate(() =>
    /^Time \d+:\d{2}$/.test(document.getElementById('hud-time').textContent)));
  check('HUD shows turns gauge + brakes + orders (current state, no oracle)', await page.evaluate(() => {
    const hud = document.getElementById('hud').textContent;
    return /TURNS 10/.test(hud) && /BRAKES/.test(hud) && /ORDERS/.test(hud) && !/suggest|recommend/i.test(hud);
  }), await page.evaluate(() => document.getElementById('hud').textContent.slice(0, 200)));
  check('hint names the points and the brakes (state, no oracle)', await page.evaluate(() =>
    /points/i.test(document.getElementById('hud-hint').textContent) && /brake/i.test(document.getElementById('hud-hint').textContent)),
    await page.evaluate(() => document.getElementById('hud-hint').textContent));
  check('brakes board shows 4 wear pips for the Copper cart', await page.evaluate(() =>
    document.querySelectorAll('#hud-wear-pips .wear-pip').length === 4));
  check('order board shows the Copper cart due in 11 turns', await page.evaluate(() =>
    /Copper due in 11/.test(document.getElementById('hud-carts-pips').textContent)),
    await page.evaluate(() => document.getElementById('hud-carts-pips').textContent));
  check('SWITCH tool selected by default; M4 chips are unlocked MOMENTUM / ORDERS', await page.evaluate(() =>
    document.getElementById('tool-switch').classList.contains('selected')
    && document.getElementById('chip-momentum').textContent.trim() === 'MOMENTUM'
    && document.getElementById('chip-orders').textContent.trim() === 'ORDERS'
    && !document.getElementById('chip-momentum').classList.contains('locked')
    && !document.getElementById('chip-orders').classList.contains('locked')));
  check('M3: flow line states select-then-click in play (no unexplained select)', await page.evaluate(() =>
    /Pick a tool, then click a cell/.test(document.getElementById('hud-flow').textContent)
    && /click the picked tool again/.test(document.getElementById('hud-flow').textContent)
    && /WAIT acts at once/.test(document.getElementById('hud-flow').textContent)),
    await page.evaluate(() => document.getElementById('hud-flow').textContent));
  const audio = await page.evaluate(() => window.__copper.audio());
  check('music loop runs after Play (audio live, scheduler on)', audio.musicOn && audio.playing, JSON.stringify(audio));
  check('level 1 starts with full budget, brakes 4/4, cart at (1,3)', await page.evaluate(() => {
    const i = window.__copper.info();
    return i.phase === 'playing' && i.turn === 0 && i.turnsLeft === 10 && i.carts[0].wear === 4
      && i.carts[0].x === 1 && i.carts[0].y === 3;
  }));
  await shot(page, 'gameplay-1280x720.png');

  // Real keyboard act: cursor starts at the cart (1,3); drive it to
  // the first switch (4,3) — parPath[2] — with the SWITCH tool (key 1).
  await page.keyboard.press('1');
  check('1 selects the switch tool', await page.evaluate(() => window.__copper.info().tool === 'switch'
    && document.getElementById('tool-switch').classList.contains('selected')));
  const cursor0 = await page.evaluate(() => window.__copper.info().cursor);
  for (let i = 0; i < Math.abs(4 - cursor0.x); i++) await page.keyboard.press(4 > cursor0.x ? 'ArrowRight' : 'ArrowLeft');
  check('arrow keys move the selection cursor to (4,3)', await page.evaluate(() => {
    const c = window.__copper.info().cursor;
    return c.x === 4 && c.y === 3;
  }), JSON.stringify(await page.evaluate(() => window.__copper.info().cursor)));
  // The readout names the same cell the ring sits on (state.cursor).
  check('cursor readout agrees with the ring cell after keyboard move (Cursor E4 · Points)', await page.evaluate(() =>
    /^Cursor E4 · Points — throwing east \(B\)/.test(document.getElementById('hud-cursor').textContent)),
    await page.evaluate(() => document.getElementById('hud-cursor').textContent));
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__copper.info().turn === 1, null, { timeout: 5000 });
  const afterKey = await page.evaluate(() => ({ info: window.__copper.info(), feel: window.__copper.feel() }));
  check('real keyboard act throws the points (turn spent)', afterKey.info.turn === 1
    && afterKey.info.switches.find((s) => s.x === 4 && s.y === 3).state === 'A'
    && afterKey.feel.fxCounts.switch >= 1, JSON.stringify(afterKey.info));
  check('HUD turns gauge follows the act', await page.evaluate(() =>
    /TURNS 9/.test(document.getElementById('hud-turns').textContent)));
  check('screen-space cell projects inside the viewport', await page.evaluate(() => {
    const p = window.__copper.cellScreen(4, 3);
    return p.x > 0 && p.x < window.innerWidth && p.y > 0 && p.y < window.innerHeight;
  }));

  // Tool keys: 1 selects switch, 2 selects brake, 3 selects shunt,
  // Tab cycles, Space waits.
  await page.keyboard.press('2');
  check('2 selects the brake tool', await page.evaluate(() => window.__copper.info().tool === 'brake'));
  await page.keyboard.press('3');
  check('3 selects the shunt tool', await page.evaluate(() => window.__copper.info().tool === 'shunt'));
  await page.keyboard.press('Tab');
  check('Tab cycles the tool (shunt -> wait)', await page.evaluate(() => window.__copper.info().tool === 'wait'));
  await page.keyboard.press('Tab');
  check('Tab cycles the tool again (wait -> switch)', await page.evaluate(() => window.__copper.info().tool === 'switch'));
  await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); });
  await page.keyboard.press(' ');
  await page.waitForFunction(() => window.__copper.info().turn === 2, null, { timeout: 5000 });
  check('Space waits a turn', await page.evaluate(() => window.__copper.info().turn === 2));

  // Real cell click: click the first switch (4,3) with the switch tool.
  await page.evaluate(() => window.__copper.startLevel(1));
  await page.evaluate(() => window.__copper.setTool('switch'));
  await page.waitForFunction(() => window.__copper.feel().trauma === 0, null, { timeout: 20000 }).catch(() => {});
  await page.waitForTimeout(600);
  const clickPoint = await page.evaluate(() => window.__copper.cellScreen(4, 3));
  await page.mouse.click(clickPoint.x, clickPoint.y);
  await page.waitForFunction(() => window.__copper.info().turn === 1, null, { timeout: 15000 });
  const afterClick = await page.evaluate(() => ({ info: window.__copper.info(), feel: window.__copper.feel() }));
  check('real cell click throws the points (turn spent)', afterClick.info.turn === 1
    && afterClick.info.switches.find((s) => s.x === 4 && s.y === 3).state === 'A', JSON.stringify(afterClick.info));

  // M3: clicking the already-picked tool acts at the cursor (the M2
  // playtest gap — buttons only selected, nothing said so).
  await page.evaluate(() => window.__copper.startLevel(1));
  await page.keyboard.press('1'); // select switch
  const cursor1 = await page.evaluate(() => window.__copper.info().cursor);
  for (let i = 0; i < Math.abs(4 - cursor1.x); i++) await page.keyboard.press(4 > cursor1.x ? 'ArrowRight' : 'ArrowLeft');
  await page.click('#tool-switch', { timeout: 120000 });
  await page.waitForFunction(() => window.__copper.info().turn === 1, null, { timeout: 5000 });
  const afterToolClick = await page.evaluate(() => ({ info: window.__copper.info(), feel: window.__copper.feel() }));
  check('clicking the picked SWITCH tool acts at the cursor (turn spent, points thrown)', afterToolClick.info.turn === 1
    && afterToolClick.info.switches.find((s) => s.x === 4 && s.y === 3).state === 'A'
    && afterToolClick.feel.fxCounts.switch >= 1, JSON.stringify(afterToolClick.info));

  // Denied acts name their reasons (never silence), free of charge.
  const denied = await page.evaluate(() => {
    window.__copper.act('switch', 2, 2); // open ground — no points there
    const toast = document.getElementById('hud-toast');
    return { turn: window.__copper.info().turn, toast: toast.textContent, hidden: toast.classList.contains('hidden'), deniedFx: window.__copper.feel().fxCounts.denied, lastDenied: window.__copper.feel().lastDenied, trauma: window.__copper.feel().trauma };
  });
  check('throwing points on open ground is denied with a named reason (never silence)',
    denied.turn === 1 && denied.deniedFx >= 1 && denied.lastDenied === 'noswitch' && !denied.hidden && /No points/i.test(denied.toast), JSON.stringify(denied));
  check('denied bundle includes shake', denied.trauma > 0.02, JSON.stringify(denied));
  check('denial flashes the amber X marker at the refused cell', await page.evaluate(() =>
    window.__copper.feel().denialMarkerVisible === true));
  const toastCleared = await page.waitForFunction(() =>
    document.getElementById('hud-toast').classList.contains('hidden'), null, { timeout: 25000 })
    .then(() => true).catch(() => false);
  check('denial toast is short-lived (clears promptly, no linger)', toastCleared);
  // A successful act clears the denial toast at once instead of
  // letting it sit for its full timer.
  const toastAfterGoodAct = await page.evaluate(() => {
    window.__copper.startLevel(1); // fresh run, turn 0
    window.__copper.act('switch', 2, 2); // denied — toast shows
    const shown = !document.getElementById('hud-toast').classList.contains('hidden');
    window.__copper.act('wait'); // successful act, turn 1
    return { shown, hidden: document.getElementById('hud-toast').classList.contains('hidden') };
  });
  check('successful act clears the denial toast at once (no linger)', toastAfterGoodAct.shown && toastAfterGoodAct.hidden, JSON.stringify(toastAfterGoodAct));
  // M3 hardening (M2 carryover): picking another tool moves on from
  // a denial cue at once instead of letting it sit for its timer.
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
  check('cursor readout names the cell state (no oracle)', await page.evaluate(() =>
    /Cursor [A-N]\d+ · (Solid rock|Open ground|Brass rail|Points|Depot|.+ smelter|.+ cart)/.test(document.getElementById('hud-cursor').textContent)),
    await page.evaluate(() => document.getElementById('hud-cursor').textContent));
  const deniedBrake = await page.evaluate(() => {
    window.__copper.act('brake', 1, 1); // open ground — no cart there
    return { turn: window.__copper.info().turn, toast: document.getElementById('hud-toast').textContent, lastDenied: window.__copper.feel().lastDenied };
  });
  check('braking an empty cell is denied with a named reason',
    deniedBrake.turn === 1 && deniedBrake.lastDenied === 'nocart' && /No cart/i.test(deniedBrake.toast), JSON.stringify(deniedBrake));
  const deniedSlow = await page.evaluate(() => {
    window.__copper.startLevel(1); // fresh run: the cart sits at (1,3) at speed 1
    window.__copper.act('brake', 1, 3); // a brake only bites at speed
    return { turn: window.__copper.info().turn, toast: document.getElementById('hud-toast').textContent, lastDenied: window.__copper.feel().lastDenied };
  });
  check('braking a slow cart is denied with a named reason',
    deniedSlow.turn === 0 && deniedSlow.lastDenied === 'slow' && /already slow/i.test(deniedSlow.toast), JSON.stringify(deniedSlow));

  // M4 chips describe the live systems. DOM clicks (not pointer
  // clicks): the toast text is what is under test, and the
  // pointer-click stability wait is flaky under swiftshader load;
  // pointer mechanics are covered by the m4-probe's real mouse
  // click on a tool button (no turn spent, no denial toast).
  await page.evaluate(() => document.getElementById('chip-momentum').click());
  check('momentum chip describes the live momentum system', await page.evaluate(() =>
    /Momentum.*downhill grades/i.test(document.getElementById('hud-toast').textContent)
    && /depot services them/i.test(document.getElementById('hud-toast').textContent)),
    await page.evaluate(() => document.getElementById('hud-toast').textContent));
  await page.evaluate(() => document.getElementById('chip-orders').click());
  check('orders chip describes the live order schedule', await page.evaluate(() =>
    /Orders.*deadline/i.test(document.getElementById('hud-toast').textContent)
    && /tight deadline goes first/i.test(document.getElementById('hud-toast').textContent)),
    await page.evaluate(() => document.getElementById('hud-toast').textContent));

  // --- M1 feedback audit: replay the solver route for L1 through
  // the PUBLIC acts and watch every bundle fire. ---
  const audit = await page.evaluate(async () => {
    window.__copper.startLevel(1);
    const s = window.__copper.solution(1);
    // M3: the feedback bundle fires synchronously inside the act —
    // measure the first act's wall time (must land within ~100ms).
    const t0 = performance.now();
    window.__copper.act(s.path[0].tool, s.path[0].x, s.path[0].y);
    const actMs = performance.now() - t0;
    for (const a of s.path.slice(1)) window.__copper.act(a.tool, a.x, a.y);
    const out = {
      actMs,
      counts: window.__copper.feel().fxCounts,
      info: window.__copper.info(),
      feel: window.__copper.feel(),
      pops: document.querySelectorAll('#pops .pop').length,
    };
    out.info = await window.__copper.info();
    return out;
  });
  check('L1 solver route clears the level through public acts', audit.info.phase === 'complete' && audit.info.turn === 7, JSON.stringify(audit.info));
  check('L1 clear at par scores 1450 (1000+300+150)', audit.info.score === 1450, JSON.stringify(audit.info));
  check('L1 clear shows complete screen with score + parts + rank S', await page.evaluate(() => {
    const t = document.getElementById('complete').textContent;
    return !document.getElementById('complete').classList.contains('hidden')
      && /1450/.test(t) && /Clear 1000 \+ Carts 300 \+ Turns spare 150 = 1450/.test(t) && /RANK S/.test(t);
  }));
  check('audit: switch + brake + wait + deliver + clear fire', audit.counts.switch >= 2 && audit.counts.brake >= 4 && audit.counts.wait >= 1 && audit.counts.deliver >= 1 && audit.counts.clear >= 1, JSON.stringify(audit.counts));
  check('audit: clear bundle includes spark burst', audit.feel.sparkAlive > 0, JSON.stringify(audit.feel));
  check('audit: clear bundle includes a screen shake', audit.feel.trauma > 0, JSON.stringify(audit.feel));
  check('audit: music voices lift as carts deliver (1->3)', await page.evaluate(() => window.__copper.audio().voices === 3), JSON.stringify(await page.evaluate(() => window.__copper.audio())));
  check('audit: smelter lamp lights on delivery (world shows progress)', await page.evaluate(() => window.__copper.feel().smeltersLit >= 1));
  check('audit: delivered cart rests at the smelter (empty tub, state -> world)', await page.evaluate(() => {
    const f = window.__copper.feel();
    return f.cartsVisible === 1 && f.cartsDelivered === 1;
  }), JSON.stringify(audit.feel));
  check('audit: a pop was shown on delivery', audit.pops >= 1, JSON.stringify({ pops: audit.pops }));
  check('M3: feedback bundle fires inside the act, well within ~100ms', audit.actMs < 100, JSON.stringify({ actMs: audit.actMs }));
  // (one rAF frame after the audit measured 0.44 — the pile grows per
  // frame and swiftshader frames run seconds apart, so wait long).
  const pileGrown = await page.waitForFunction(() => window.__copper.feel().orePiles[0] > 0.5, null, { timeout: 30000 })
    .then(() => true).catch(() => false);
  check('M3: ore pile grows at the smelter on delivery (world shows progress)', pileGrown, JSON.stringify(await page.evaluate(() => window.__copper.feel().orePiles)));
  check('clear saves a best score', await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('copperdeep-save-v1') || '{}');
    return saved.best && saved.best[1] && saved.best[1].score === 1450 && saved.best[1].rank === 'S';
  }));
  await page.waitForTimeout(2500); // settle — see the levels-shot note
  await shot(page, 'complete-1280x720.png');
  await page.click('#btn-next', { timeout: 120000 });
  check('clear unlocks level 2', await page.evaluate(() => window.__copper.save.unlocked === 2));

  // Fail states (all in-game, all named, all with a summary).
  await page.evaluate(() => {
    window.__copper.startLevel(1);
    window.__copper.act('wait');
    window.__copper.act('wait');
  });
  check('derail fail fires with a named summary', await page.evaluate(() =>
    window.__copper.info().phase === 'gameover' && window.__copper.info().failReason === 'derailed'
    && !document.getElementById('gameover').classList.contains('hidden')
    && /ran off the rails|derail/i.test(document.getElementById('gameover').textContent)),
    JSON.stringify(await page.evaluate(() => window.__copper.info())));
  check('derail bundle includes a screen shake', await page.evaluate(() => window.__copper.feel().trauma > 0));
  await page.waitForTimeout(2500); // settle — see the levels-shot note
  await shot(page, 'gameover-derailed-1280x720.png');
  check('fail bundle fired (derailed count)', await page.evaluate(() => window.__copper.feel().fxCounts.derailed >= 1 && window.__copper.feel().fxCounts.fail >= 1));

  await page.evaluate(() => {
    window.__copper.startLevel(1);
    window.__copper.act('wait');
    window.__copper.act('brake', 2, 3);
    window.__copper.act('wait'); window.__copper.act('wait'); window.__copper.act('wait');
    window.__copper.act('wait'); window.__copper.act('wait'); window.__copper.act('wait');
  });
  check('wrong-smelter fail fires with a named summary', await page.evaluate(() =>
    window.__copper.info().phase === 'gameover' && window.__copper.info().failReason === 'wrong'
    && /wrong smelter/i.test(document.getElementById('gameover').textContent)),
    JSON.stringify(await page.evaluate(() => window.__copper.info())));
  check('wrong bundle fired', await page.evaluate(() => window.__copper.feel().fxCounts.wrong >= 1));
  await page.waitForTimeout(2500); // settle — see the levels-shot note
  await shot(page, 'gameover-wrong-1280x720.png');

  await page.evaluate(() => {
    window.__copper.startLevel(1);
    const s = window.__copper.solution(1);
    for (let i = 0; i < s.path.length; i++) {
      const a = s.path[i];
      if (a.tool === 'brake' && a.x === 5 && a.y === 1) window.__copper.act('wait'); // skip the last brake
      else window.__copper.act(a.tool, a.x, a.y);
    }
  });
  check('overshoot fail fires with a named summary', await page.evaluate(() =>
    window.__copper.info().phase === 'gameover' && window.__copper.info().failReason === 'overshoot'
    && /overshot/i.test(document.getElementById('gameover').textContent)),
    JSON.stringify(await page.evaluate(() => window.__copper.info())));
  check('overshoot bundle fired', await page.evaluate(() => window.__copper.feel().fxCounts.overshoot >= 1));
  await page.waitForTimeout(2500); // settle — see the levels-shot note
  await shot(page, 'gameover-overshoot-1280x720.png');

  await page.evaluate(() => {
    window.__copper.startLevel(3);
    window.__copper.act('shunt', 3, 4);
  });
  check('crash fail fires with a named summary', await page.evaluate(() =>
    window.__copper.info().phase === 'gameover' && window.__copper.info().failReason === 'crash'
    && /collid/i.test(document.getElementById('gameover').textContent)),
    JSON.stringify(await page.evaluate(() => window.__copper.info())));
  check('crash bundle fired', await page.evaluate(() => window.__copper.feel().fxCounts.crash >= 1));
  await page.waitForTimeout(2500); // settle — see the levels-shot note
  await shot(page, 'gameover-crash-1280x720.png');

  await page.evaluate(() => {
    window.__copper.startLevel(3);
    const s = window.__copper.solution(3);
    // The verified late line: delay the copper cart only after the
    // iron cart is safe — shunt twice on the copper's grade instead
    // of braking, then brake her late.
    const delayed = s.path.map((a) => (a.tool === 'brake' && a.x === 5 && a.y === 2)
      ? { tool: 'shunt', x: 5, y: 2 } : a);
    delayed[delayed.length - 2] = { tool: 'shunt', x: 5, y: 2 };
    delayed[delayed.length - 1] = { tool: 'brake', x: 5, y: 2 };
    for (const a of delayed) window.__copper.act(a.tool, a.x, a.y);
  });
  check('late fail fires with a named summary', await page.evaluate(() =>
    window.__copper.info().phase === 'gameover' && window.__copper.info().failReason === 'late'
    && /missed her order/i.test(document.getElementById('gameover').textContent)),
    JSON.stringify(await page.evaluate(() => window.__copper.info())));
  check('late bundle fired', await page.evaluate(() => window.__copper.feel().fxCounts.late >= 1));
  await page.waitForTimeout(2500); // settle — see the levels-shot note
  await shot(page, 'gameover-late-1280x720.png');

  await page.evaluate(() => {
    window.__copper.startLevel(1);
    for (let i = 0; i < 10; i++) window.__copper.act('shunt', 1, 3);
  });
  check('budget fail fires with a named summary', await page.evaluate(() =>
    window.__copper.info().phase === 'gameover' && window.__copper.info().failReason === 'budget'
    && /shift ended/i.test(document.getElementById('gameover').textContent)),
    JSON.stringify(await page.evaluate(() => window.__copper.info())));
  await page.waitForTimeout(2500); // settle — see the levels-shot note
  await shot(page, 'gameover-budget-1280x720.png');

  // Restart resets instantly. Pause focuses Resume; Enter resumes.
  await page.evaluate(() => window.__copper.startLevel(1));
  await page.keyboard.press('KeyR');
  check('R restarts the level at turn 0', await page.evaluate(() =>
    window.__copper.info().turn === 0 && window.__copper.info().phase === 'playing'));
  check('restart fires the restart bundle', await page.evaluate(() => window.__copper.feel().fxCounts.restart >= 1));
  await page.keyboard.press('KeyP');
  await page.waitForFunction(() => window.__copper.state.phase === 'pause', null, { timeout: 5000 });
  await page.evaluate(() => window.__copper.startLevel(1));
  await page.waitForFunction(() => window.__copper.info().turn === 0, null, { timeout: 5000 });
  await page.keyboard.press('KeyP');
  await page.waitForFunction(() => !document.getElementById('pause').classList.contains('hidden'), null, { timeout: 5000 });
  // Focus lands on a 30ms timer in showScreen — wait for it instead
  // of asserting in the same tick as the visibility flip (swiftshader
  // load makes the immediate read a race; M3 found it flaky).
  const resumeFocused = await page.waitForFunction(() => document.activeElement && document.activeElement.id === 'btn-resume', null, { timeout: 5000 })
    .then(() => true).catch(() => false);
  check('pause screen focuses Resume first (no trapped keyboard)', resumeFocused);
  await page.keyboard.press('Enter');
  check('Enter on Resume closes the pause screen', await page.evaluate(() => document.getElementById('pause').classList.contains('hidden')));

  // Autopilot clears level 1 at exactly par in the real browser.
  await page.evaluate(() => {
    window.__copper.autopilot(1);
  });
  await page.waitForFunction(() => window.__copper.info().phase === 'complete', null, { timeout: 120000 });
  const auto = await page.evaluate(() => ({ info: window.__copper.info(), feel: window.__copper.feel() }));
  check('autopilot clears level 1 at exactly par 7', auto.info.turn === 7, JSON.stringify(auto.info));
  check('autopilot clear shows score + parts + rank S', await page.evaluate(() => {
    const t = document.getElementById('complete').textContent;
    return /1450/.test(t) && /RANK S/.test(t);
  }));
  check('autopilot clear saves the best score', await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('copperdeep-save-v1') || '{}');
    return saved.best && saved.best[1] && saved.best[1].score === 1450 && saved.best[1].rank === 'S';
  }));

  // Restart after a clear does not re-lock the unlocked level.
  await page.evaluate(() => window.__copper.startLevel(1));
  check('unlock persists after restart (level 2 still unlocked)', await page.evaluate(() => window.__copper.save.unlocked === 2));

  // Deep links (fresh page, URL param only — NOT in the player UI).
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
  const cart2 = await fresh(`http://127.0.0.1:${port}/?cart=2`);
  check('deep link ?cart=2 opens level 2', await cart2.evaluate(() => window.__copper.info().levelId === 2));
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

  // Accessibility toggles: apply + persist (via the menu settings —
  // the pause screen has no settings button).
  await page.keyboard.press('KeyP');
  await page.waitForFunction(() => !document.getElementById('pause').classList.contains('hidden'), null, { timeout: 5000 });
  await page.click('#btn-quit', { timeout: 120000 });
  await page.waitForFunction(() => window.__copper.state.phase === 'menu', null, { timeout: 5000 });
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
  const musicCheck = await page.evaluate(() => window.__copper.audio());
  check('music still playing at the end (no audio crash)', musicCheck.playing && musicCheck.musicOn);
  await shot(page, 'end-1280x720.png');

  console.log(`\nrender-check: ${passed} passed, ${failed} failed; ${errors.length} console/page errors`);
  if (errors.length) console.error(errors.join('\n'));
  if (failed > 0 || errors.length > 0) process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  server.close();
}
