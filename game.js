// Copperdeep v0.4.0 — Three.js presentation layer.
// Pure sim lives in physics.js (no DOM, no Three.js). This file owns
// rendering, input, audio, game feel and the screen stack.
//
// Every input is a discrete tap (click a cell / keyboard cursor +
// confirm), never a hold, so tap-only playtest tooling can genuinely
// play it (Tide/Cycle lessons). The order board, wear gauges and
// switch states show where things ARE (state), never where to act:
// NO suggested switch, no preview of uncommitted moves, no
// next-step oracle of any kind — feedback shows where things are
// (carts rolling, switches thrown, brakes wearing, orders due),
// never where they should go (Orbit lesson).
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import {
  VERSION, SAVE_KEY, LEVELS, levelById,
  createRun, startRun, act as simAct, solve, rankFor, legalActions,
  brakeCost,
  idx,
  defaultSave, parseSave, serializeSave, recordBest, isLevelUnlocked,
  FEEDBACK, clamp, mulberry32,
} from './physics.js';

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------------ save
let save;
try {
  save = parseSave(localStorage.getItem(SAVE_KEY) || '');
} catch {
  save = defaultSave();
}
function persistSave() {
  try { localStorage.setItem(SAVE_KEY, serializeSave(save)); } catch { /* private mode */ }
}
const settings = save.settings;

const params = new URLSearchParams(location.search);
const urlLevel = Number(params.get('cart') || 0);
const urlUnlock = params.get('unlock') === '1';
if (urlUnlock) {
  save.unlocked = LEVELS.length;
  persistSave();
}

// ------------------------------------------------------------------ state
const state = {
  phase: 'menu', // 'menu' | 'playing' | 'pause' | 'complete' | 'gameover'
  screenStack: ['menu'],
  levelId: 1,
  run: null, // active sim run (real or demo)
  demo: true,
  demoLevel: 1,
  demoNextAt: 0, // real-time scheduling (frame dt is clamped, so
  // game-time timers crawl under swiftshader — Tide lesson)
  demoPath: [],
  demoIndex: 0,
  runTime: 0,
  hitStopUntil: 0,
  trauma: 0,
  flashT: 0,
  lastDenied: null,
  tool: 'switch',
  autopilot: false,
  autoNextAt: 0, // real-time scheduling (see demoNextAt)
  autoIndex: 0,
  autoPath: [],
  cursor: { x: 0, y: 0 },
  toastUntil: 0,
  cartsDelivered: 0, // carts delivered so far (music lifts with it)
  cartPulse: 0, // cart lantern shimmer phase
  dustPhase: 0, // groundwater + dust shimmer phase
};
const fxCounts = {
  switch: 0, brake: 0, shunt: 0, wait: 0,
  deliver: 0, denied: 0, derailed: 0, overshoot: 0, wrong: 0,
  crash: 0, late: 0, clear: 0, fail: 0, restart: 0,
};
let denialMarker = null; // amber X flashed at a denied cell
let denialMarkerT = 0;
let cursorBeam = null; // vertical beam so the cursor reads above the rock face
let prevScore = 0;
const DENIED_TEXT = {
  offboard: 'Off the workings — that way is solid rock.',
  badcell: 'Not a cell.',
  badtool: 'Unknown tool.',
  none: 'This shift is decided.',
  noswitch: 'No points there to throw.',
  nocart: 'No cart there to brake or shunt.',
  slow: 'She is already slow — a brake only bites at speed.',
  worn: 'The brakes are worn out — service them at the depot.',
  done: 'That cart is already in her smelter.',
};
const DENIED_TOOL_TEXT = {
  brake: {
    slow: 'She is already slow — a brake only bites at speed.',
    worn: 'The brakes are worn out — service them at the depot.',
    nocart: 'No cart there to brake.',
    done: 'That cart is already in her smelter.',
  },
  shunt: {
    nocart: 'No cart there to shunt.',
    done: 'That cart is already in her smelter.',
  },
};
function deniedText(tool, reason) {
  return (DENIED_TOOL_TEXT[tool] && DENIED_TOOL_TEXT[tool][reason])
    || DENIED_TEXT[reason]
    || 'That action is blocked.';
}

// ------------------------------------------------------------------ audio
let audioCtx = null;
let masterGain = null;
let musicOn = settings.music !== false;
let musicTimer = null;
let musicBeat = 0;
let musicPlaying = false;
function ensureAudio() {
  if (audioCtx) {
    if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
    return true;
  }
  try {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = settings.muted ? 0 : (settings.volume ?? 0.8);
    masterGain.connect(audioCtx.destination);
    return true;
  } catch {
    return false;
  }
}
function tone(freq, dur, type = 'sine', vol = 0.2, slideTo = null, delay = 0) {
  if (!audioCtx || settings.sfx === false) return;
  const t0 = audioCtx.currentTime + delay;
  const osc = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (slideTo) osc.frequency.exponentialRampToValueAtTime(Math.max(20, slideTo), t0 + dur);
  g.gain.setValueAtTime(0, t0);
  g.gain.linearRampToValueAtTime(vol, t0 + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  osc.connect(g); g.connect(masterGain);
  osc.start(t0); osc.stop(t0 + dur + 0.05);
}
function noiseBurst(dur, vol, freq, delay = 0) {
  if (!audioCtx || settings.sfx === false) return;
  const t0 = audioCtx.currentTime + delay;
  const len = Math.max(1, Math.floor(audioCtx.sampleRate * dur));
  const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
  const data = buf.getChannelData(0);
  for (let i = 0; i < len; i++) data[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const src = audioCtx.createBufferSource();
  src.buffer = buf;
  const filter = audioCtx.createBiquadFilter();
  filter.type = 'bandpass'; filter.frequency.value = freq; filter.Q.value = 0.9;
  const g = audioCtx.createGain();
  g.gain.setValueAtTime(vol, t0);
  g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  src.connect(filter); filter.connect(g); g.connect(masterGain);
  src.start(t0);
}
const SFX = {
  switch() { tone(180, 0.1, 'square', 0.12, 140); noiseBurst(0.08, 0.12, 900); tone(260, 0.08, 'triangle', 0.08, 220, 0.04); },
  brake() { tone(800, 0.28, 'sawtooth', 0.08, 220); noiseBurst(0.22, 0.12, 2400); },
  shunt() { tone(90, 0.18, 'sine', 0.18, 60); noiseBurst(0.12, 0.12, 300); },
  wait() { noiseBurst(0.14, 0.07, 1400); tone(196, 0.12, 'sine', 0.05, 165); },
  deliver() { tone(659, 0.18, 'sine', 0.12); tone(880, 0.24, 'sine', 0.10, null, 0.09); tone(1318, 0.2, 'sine', 0.05, null, 0.16); },
  denied() { tone(120, 0.14, 'square', 0.16, 85); noiseBurst(0.1, 0.12, 350); },
  'denied-noswitch'() { noiseBurst(0.14, 0.12, 500); tone(98, 0.14, 'square', 0.1, 75); },
  'denied-nocart'() { tone(180, 0.16, 'square', 0.14, 120); noiseBurst(0.12, 0.1, 600); },
  'denied-slow'() { tone(220, 0.14, 'triangle', 0.1, 185); noiseBurst(0.1, 0.08, 500, 0.05); },
  'denied-worn'() { tone(147, 0.2, 'sawtooth', 0.12, 90); noiseBurst(0.2, 0.1, 450); },
  'denied-done'() { tone(330, 0.12, 'sine', 0.08, 262); },
  derailed() { noiseBurst(0.5, 0.2, 800); tone(98, 0.5, 'sawtooth', 0.12, 55); noiseBurst(0.4, 0.14, 300, 0.15); },
  overshoot() { tone(1200, 0.3, 'sine', 0.1, 300); noiseBurst(0.4, 0.16, 700, 0.1); },
  wrong() { tone(220, 0.4, 'sawtooth', 0.1, 207); tone(233, 0.4, 'sawtooth', 0.1, 220, 0.05); },
  crash() { noiseBurst(0.6, 0.22, 600); tone(70, 0.6, 'sawtooth', 0.16, 40); noiseBurst(0.5, 0.14, 250, 0.2); },
  late() { tone(220, 0.5, 'triangle', 0.14, 110); tone(165, 0.6, 'triangle', 0.12, 82, 0.12); },
  clear() { [523, 659, 784, 1046, 1318].forEach((f, i) => tone(f, 0.45, 'sine', 0.16, null, i * 0.09)); tone(392, 0.8, 'triangle', 0.12, null, 0.05); },
  fail() { tone(220, 0.6, 'sawtooth', 0.14, 60); noiseBurst(0.5, 0.1, 400); },
  restart() { noiseBurst(0.2, 0.1, 1400); tone(330, 0.14, 'sine', 0.08, 440); },
  lowturns() { tone(440, 0.08, 'sine', 0.1); tone(440, 0.08, 'sine', 0.08, null, 0.12); },
  ui() { tone(520, 0.07, 'sine', 0.08); },
};
function playSfx(name) {
  if (!ensureAudio()) return;
  try { (SFX[name] || SFX.ui)(); } catch { /* audio is best-effort */ }
}
// Generative mine music: low drones + sparse plucks + a pickaxe
// tick on the beat; density and brightness lift as carts deliver
// (world-visible progression has an audible twin).
const MUSIC_SCALE = [98, 110, 130.8, 146.8, 164.8, 196, 220];
function cartsFrac() {
  if (!state.run || state.demo) return 0;
  const total = state.run.board.carts.length;
  return total ? state.cartsDelivered / total : 0;
}
function musicTick() {
  if (!audioCtx || !musicOn) return;
  const frac = cartsFrac();
  const voices = 1 + Math.min(2, Math.floor(frac * 3));
  const beat = musicBeat++;
  const root = MUSIC_SCALE[(beat >> 2) % 4];
  tone(root / 2, 1.8, 'triangle', 0.06);
  if (voices >= 2 && beat % 2 === 0) tone(root * 1.5, 0.9, 'sine', 0.05);
  if (voices >= 3) tone(MUSIC_SCALE[(beat * 3 + 2) % MUSIC_SCALE.length] * 2, 0.4, 'sine', 0.05);
  if (frac >= 0.99 && beat % 2 === 1) {
    tone(MUSIC_SCALE[(beat + 4) % MUSIC_SCALE.length] * 3, 0.28, 'sine', 0.04);
  }
  // The pickaxe keeps time: a bright tick on every fourth beat.
  if (beat % 4 === 0) noiseBurst(0.05, 0.05, 3200);
}
function startMusic() {
  if (!ensureAudio() || !musicOn) return;
  if (musicPlaying) return;
  musicPlaying = true;
  musicTimer = setInterval(musicTick, 460);
}
function stopMusic() {
  musicPlaying = false;
  if (musicTimer) { clearInterval(musicTimer); musicTimer = null; }
}
function audioInfo() {
  return {
    frac: cartsFrac(), voices: 1 + Math.min(2, Math.floor(cartsFrac() * 3)),
    playing: musicPlaying, musicOn,
  };
}

// ------------------------------------------------------------------ three
let renderer = null;
let composer = null; // selective bloom chain (smelter mouths + lanterns only)
let scene = null;
let camera = null;
let boardGroup = null;
let cellViews = []; // per-cell { group, kind, floor, rail, lever, smelter, grade, depot }
let currentBoard = null; // board the camera is framed on (resize re-frames it)
let cartViews = []; // per-cart { group, body, load, lantern, wheels }
let cursorRing = null;
let hoverRing = null;
let farGlow = null; // { group, disc } the distant tunnel glow
let sparkPool = null; // pooled amber sparks
let dustPool = null; // pooled copper dust
let camBase = new THREE.Vector3(0, 10, 12);
let camTarget = new THREE.Vector3(0, 0, 0);
let fpsSamples = [];
let webglOk = false;
let hoverCell = null;
const CELL = 1.6;
const ORE_COLORS = { copper: 0xe07840, iron: 0xc8b8a8, tin: 0xe8e8f0 };
const ORE_NAMES = { copper: 'Copper', iron: 'Iron', tin: 'Tin' };

function canvasTexture(size, draw) {
  const c = document.createElement('canvas');
  c.width = size; c.height = size;
  const g = c.getContext('2d');
  draw(g, size);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}
function rockTexture(base, fleck, seed) {
  return canvasTexture(256, (g, s) => {
    const rng = mulberry32(seed);
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 900; i++) {
      g.fillStyle = `rgba(${fleck},${0.06 + rng() * 0.14})`;
      const x = rng() * s, y = rng() * s, r = 1 + rng() * 3;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
    g.strokeStyle = 'rgba(0,0,0,0.3)'; g.lineWidth = 3;
    for (let r = 0; r < 4; r++) {
      g.beginPath(); g.moveTo(0, r * 64); g.lineTo(s, r * 64); g.stroke();
      const off = (r % 2) * 42;
      for (let c = 0; c < 4; c++) {
        g.beginPath(); g.moveTo(off + c * 64, r * 64); g.lineTo(off + c * 64, (r + 1) * 64); g.stroke();
      }
    }
    // Copper veins: thin amber seams through the rock.
    for (let i = 0; i < 8; i++) {
      g.strokeStyle = `rgba(224,120,64,${0.15 + rng() * 0.25})`;
      g.lineWidth = 1 + rng() * 2;
      g.beginPath();
      let x = rng() * s, y = rng() * s;
      g.moveTo(x, y);
      for (let j = 0; j < 4; j++) { x += (rng() - 0.5) * 60; y += (rng() - 0.5) * 60; g.lineTo(x, y); }
      g.stroke();
    }
  });
}
function floorTexture(base, fleck, seed) {
  return canvasTexture(256, (g, s) => {
    const rng = mulberry32(seed);
    g.fillStyle = base; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 500; i++) {
      g.fillStyle = `rgba(${fleck},${0.08 + rng() * 0.16})`;
      const x = rng() * s, y = rng() * s, r = 1 + rng() * 4;
      g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
    }
    for (let i = 0; i < 30; i++) {
      g.strokeStyle = `rgba(0,0,0,${0.1 + rng() * 0.15})`;
      g.lineWidth = 1 + rng() * 2;
      g.beginPath();
      const x = rng() * s, y = rng() * s;
      g.moveTo(x, y); g.lineTo(x + (rng() - 0.5) * 50, y + (rng() - 0.5) * 50);
      g.stroke();
    }
  });
}
function waterTexture(seed) {
  return canvasTexture(128, (g, s) => {
    const rng = mulberry32(seed);
    g.fillStyle = '#0e2a30'; g.fillRect(0, 0, s, s);
    for (let i = 0; i < 50; i++) {
      g.strokeStyle = `rgba(64,160,170,${0.15 + rng() * 0.3})`;
      g.lineWidth = 1 + rng() * 2;
      g.beginPath();
      const x = rng() * s, y = rng() * s;
      g.moveTo(x, y);
      g.bezierCurveTo(x + 20, y - 6, x + 40, y + 6, x + 60, y);
      g.stroke();
    }
  });
}
function cellToWorld(board, x, y) {
  return {
    x: (x - (board.cols - 1) / 2) * CELL,
    z: (y - (board.rows - 1) / 2) * CELL,
  };
}
function worldToCell(board, wx, wz) {
  const x = Math.round(wx / CELL + (board.cols - 1) / 2);
  const y = Math.round(wz / CELL + (board.rows - 1) / 2);
  return { x, y };
}

function initThree() {
  const container = $('game-container');
  renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  container.appendChild(renderer.domElement);

  scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x17100a, 30, 70);
  camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 200);

  try {
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  } catch { /* IBL is a nicety, not a gate */ }

  // Cavern dome: dark rock above, a warm ember glow low on the
  // far wall where the main tunnel runs.
  const skyCanvas = document.createElement('canvas');
  skyCanvas.width = 4; skyCanvas.height = 256;
  const sctx = skyCanvas.getContext('2d');
  const skyGrad = sctx.createLinearGradient(0, 0, 0, 256);
  skyGrad.addColorStop(0, '#0a0603');
  skyGrad.addColorStop(0.45, '#1c110a');
  skyGrad.addColorStop(0.62, '#3a2212');
  skyGrad.addColorStop(0.75, '#8a4a20');
  skyGrad.addColorStop(1, '#241408');
  sctx.fillStyle = skyGrad; sctx.fillRect(0, 0, 4, 256);
  const skyTex = new THREE.CanvasTexture(skyCanvas);
  const skyDome = new THREE.Mesh(
    new THREE.SphereGeometry(70, 24, 16),
    new THREE.MeshBasicMaterial({ map: skyTex, side: THREE.BackSide, fog: false }),
  );
  scene.add(skyDome);

  // The far tunnel glow: a warm disc low on the far wall (blooms).
  const glowDisc = new THREE.Mesh(
    new THREE.CircleGeometry(4.5, 32),
    new THREE.MeshBasicMaterial({ color: 0xffa050, fog: false }),
  );
  glowDisc.position.set(-26, 4, -48);
  glowDisc.lookAt(0, 8, 0);
  scene.add(glowDisc);
  farGlow = { group: glowDisc, disc: glowDisc };

  composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(
    new THREE.Vector2(window.innerWidth, window.innerHeight), 0.55, 0.4, 0.85,
  );
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  const hemi = new THREE.HemisphereLight(0x8a6a4a, 0x1a120a, 0.5);
  scene.add(hemi);
  const lanternKey = new THREE.DirectionalLight(0xffb070, 1.3);
  lanternKey.position.set(-14, 12, 8);
  lanternKey.castShadow = true;
  lanternKey.shadow.mapSize.set(2048, 2048);
  lanternKey.shadow.camera.left = -16; lanternKey.shadow.camera.right = 16;
  lanternKey.shadow.camera.top = 16; lanternKey.shadow.camera.bottom = -16;
  lanternKey.shadow.camera.far = 60;
  lanternKey.shadow.bias = -0.0005;
  scene.add(lanternKey);
  const tealFill = new THREE.DirectionalLight(0x2a7a8a, 0.35);
  tealFill.position.set(12, 10, -10);
  scene.add(tealFill);

  // Backdrop: the deep mine — rock walls, timber shoring frames,
  // hanging lanterns, teal groundwater pools, dust in the air.
  const backdrop = new THREE.Group();
  const rng = mulberry32(42);
  const rockMat = new THREE.MeshStandardMaterial({ color: 0x3a2418, roughness: 1 });
  for (let i = 0; i < 11; i++) {
    const h = 4 + rng() * 8;
    const crag = new THREE.Mesh(new THREE.DodecahedronGeometry(4 + rng() * 5, 0), rockMat);
    const ang = (i / 11) * Math.PI * 2 + rng() * 0.4;
    const dist = 26 + rng() * 14;
    crag.position.set(Math.cos(ang) * dist, h / 2 - 0.5, Math.sin(ang) * dist - 6);
    crag.scale.y = h / 8;
    backdrop.add(crag);
  }
  // Timber shoring: A-frames marching into the dark on both sides.
  const timberMat = new THREE.MeshStandardMaterial({ color: 0x4a3826, roughness: 0.9 });
  for (let i = 0; i < 7; i++) {
    const z = -8 - i * 6;
    for (const side of [-1, 1]) {
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.5, 7, 0.5), timberMat);
      post.position.set(side * 15, 3.5, z);
      post.castShadow = true;
      backdrop.add(post);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(30.5, 0.5, 0.5), timberMat);
    beam.position.set(0, 7, z);
    backdrop.add(beam);
  }
  // Hanging lanterns: amber spheres with a point light each (two
  // real lights; the rest are emissive only, for the budget).
  const lanternPositions = [[-12, 5, -10], [10, 5, -14], [0, 5.5, -22]];
  lanternPositions.forEach(([lx, ly, lz], li) => {
    const lamp = new THREE.Mesh(
      new THREE.SphereGeometry(0.32, 12, 10),
      new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: 0xffc878, emissiveIntensity: 3 }),
    );
    lamp.position.set(lx, ly, lz);
    backdrop.add(lamp);
    const chain = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, 1.6, 6), timberMat);
    chain.position.set(lx, ly + 0.9, lz);
    backdrop.add(chain);
    if (li < 2) {
      const pl = new THREE.PointLight(0xffc878, 12, 18, 1.8);
      pl.position.set(lx, ly, lz);
      backdrop.add(pl);
    }
  });
  // Teal groundwater: still pools catching the lantern light.
  const waterTex = waterTexture(7);
  waterTex.repeat.set(6, 2);
  for (const [px, pz, pw] of [[-14, -16, 12], [14, -18, 10], [0, -24, 16]]) {
    const pool = new THREE.Mesh(
      new THREE.PlaneGeometry(pw, 5),
      new THREE.MeshStandardMaterial({ map: waterTex, color: 0x4a9aa8, roughness: 0.15, metalness: 0.2 }),
    );
    pool.rotation.x = -Math.PI / 2;
    pool.position.set(px, -0.4, pz);
    backdrop.add(pool);
  }
  // Dust motes: soft sprites drifting in the lantern light.
  const mistTex = canvasTexture(128, (g, s) => {
    const grad = g.createRadialGradient(64, 64, 4, 64, 64, 62);
    grad.addColorStop(0, 'rgba(224,180,120,0.5)');
    grad.addColorStop(1, 'rgba(224,180,120,0)');
    g.fillStyle = grad; g.fillRect(0, 0, s, s);
  });
  for (let i = 0; i < 10; i++) {
    const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: mistTex, transparent: true, opacity: 0.3, depthWrite: false }));
    spr.scale.set(8 + rng() * 7, 2.5 + rng() * 2, 1);
    spr.position.set(-24 + rng() * 48, 1 + rng() * 2, -14 + rng() * 6);
    backdrop.add(spr);
  }
  scene.add(backdrop);

  // Particle pools (shared textures, hidden until spawned).
  const puffTex = canvasTexture(64, (g, s) => {
    const grad = g.createRadialGradient(32, 32, 2, 32, 32, 30);
    grad.addColorStop(0, 'rgba(255,255,255,0.9)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad; g.fillRect(0, 0, s, s);
  });
  function makePool(n, color) {
    const pool = [];
    for (let i = 0; i < n; i++) {
      const spr = new THREE.Sprite(new THREE.SpriteMaterial({
        map: puffTex, color, transparent: true, opacity: 0, depthWrite: false,
      }));
      spr.visible = false;
      spr.userData = { life: 0, max: 1, vel: new THREE.Vector3(), grow: 1 };
      scene.add(spr);
      pool.push(spr);
    }
    return pool;
  }
  sparkPool = makePool(80, 0xffc878);
  dustPool = makePool(80, 0xc87848);

  // Cursor ring + hover ring + vertical beam.
  cursorRing = new THREE.Mesh(
    new THREE.RingGeometry(0.72, 0.92, 32),
    new THREE.MeshBasicMaterial({ color: 0xffc878, transparent: true, opacity: 0.95, side: THREE.DoubleSide }),
  );
  cursorRing.rotation.x = -Math.PI / 2;
  cursorRing.position.y = 0.06;
  cursorRing.visible = false;
  scene.add(cursorRing);
  hoverRing = new THREE.Mesh(
    new THREE.RingGeometry(0.72, 0.86, 32),
    new THREE.MeshBasicMaterial({ color: 0x4aa8b8, transparent: true, opacity: 0.7, side: THREE.DoubleSide }),
  );
  hoverRing.rotation.x = -Math.PI / 2;
  hoverRing.position.y = 0.06;
  hoverRing.visible = false;
  scene.add(hoverRing);
  cursorBeam = new THREE.Mesh(
    new THREE.CylinderGeometry(0.06, 0.06, 1.6, 8, 1, true),
    new THREE.MeshBasicMaterial({ color: 0xffc878, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }),
  );
  cursorBeam.position.y = 0.8;
  cursorBeam.visible = false;
  scene.add(cursorBeam);
  // Denial marker: amber X flashed at a refused cell.
  denialMarker = new THREE.Group();
  const xMat = new THREE.MeshBasicMaterial({ color: 0xe8a33a, transparent: true, opacity: 0.95 });
  for (const rot of [Math.PI / 4, -Math.PI / 4]) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.16, 0.16), xMat);
    bar.rotation.z = rot;
    denialMarker.add(bar);
  }
  denialMarker.position.y = 0.5;
  denialMarker.visible = false;
  scene.add(denialMarker);

  boardGroup = new THREE.Group();
  scene.add(boardGroup);

  // A resize after level load used to update the aspect but never
  // re-frame the board, so a resized window could crop the bottom
  // rows off-screen (Harborlight M2 fix). Re-frame on every resize.
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    composer.setSize(window.innerWidth, window.innerHeight);
    if (currentBoard) {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => frameCamera(currentBoard), 120);
    }
  });
  webglOk = true;
}

let rockMat = null;
let floorMat = null;
let brassMat = null;
let brassDarkMat = null;
let timberMat = null;
let cartTimberMat = null;
let waterTex = null;
function buildLevelView(board) {
  if (!boardGroup) return;
  while (boardGroup.children.length) {
    const c = boardGroup.children.pop();
    c.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
  }
  cellViews = [];
  cartViews = [];
  if (!rockMat) {
    rockMat = new THREE.MeshStandardMaterial({ map: rockTexture('#4a2c1a', '20,12,8', 11), roughness: 0.95 });
    floorMat = new THREE.MeshStandardMaterial({ map: floorTexture('#2c1e12', '60,40,24', 23), roughness: 1 });
    brassMat = new THREE.MeshStandardMaterial({ color: 0xc9a24a, metalness: 0.85, roughness: 0.35 });
    brassDarkMat = new THREE.MeshStandardMaterial({ color: 0x8a6a2a, metalness: 0.7, roughness: 0.5 });
    timberMat = new THREE.MeshStandardMaterial({ color: 0x4a3826, roughness: 0.9 });
    cartTimberMat = new THREE.MeshStandardMaterial({ color: 0x6b4a2f, roughness: 0.85 });
    waterTex = waterTexture(5);
  }
  const slab = new THREE.Mesh(
    new THREE.BoxGeometry(board.cols * CELL + 0.5, 0.5, board.rows * CELL + 0.5),
    new THREE.MeshStandardMaterial({ color: 0x241608, roughness: 1 }),
  );
  slab.position.y = -0.35;
  slab.receiveShadow = true;
  boardGroup.add(slab);

  const railBarGeo = new THREE.BoxGeometry(CELL * 0.95, 0.07, 0.09);
  const railBarGeoShort = new THREE.BoxGeometry(CELL * 0.55, 0.07, 0.09);
  const sleeperGeo = new THREE.BoxGeometry(CELL * 0.9, 0.05, 0.18);
  const floorGeo = new THREE.PlaneGeometry(CELL - 0.08, CELL - 0.08);

  function addRails(view, kind, rotY) {
    // Two brass bars + timber sleepers, rotated to the track's run.
    for (const side of [-0.28, 0.28]) {
      const bar = new THREE.Mesh(railBarGeo, brassMat);
      bar.position.y = 0.08;
      bar.rotation.y = rotY;
      const off = new THREE.Vector3(side, 0, 0).applyAxisAngle(new THREE.Vector3(0, 1, 0), rotY);
      bar.position.x = off.x;
      bar.position.z = off.z;
      bar.castShadow = true;
      view.group.add(bar);
    }
    for (const along of [-0.55, 0, 0.55]) {
      const sl = new THREE.Mesh(sleeperGeo, timberMat);
      sl.position.y = 0.03;
      sl.rotation.y = rotY + Math.PI / 2;
      const off = new THREE.Vector3(0, 0, along).applyAxisAngle(new THREE.Vector3(0, 1, 0), rotY);
      sl.position.x = off.x;
      sl.position.z = off.z;
      view.group.add(sl);
    }
    return railBarGeoShort;
  }

  for (let y = 0; y < board.rows; y++) {
    for (let x = 0; x < board.cols; x++) {
      const i = y * board.cols + x;
      const t = board.terrain[i];
      const w = cellToWorld(board, x, y);
      const view = { group: new THREE.Group(), kind: t, floor: null, lever: null, leverTarget: 0, smelter: null, grade: null, depot: null };
      view.group.position.set(w.x, 0, w.z);
      boardGroup.add(view.group);
      cellViews[i] = view;
      if (t === '#') {
        // The camera sits south of the mine, so the southernmost
        // rock row is the front wall: a full-height block there hides
        // the bottom row's carts behind it (Harborlight M2 lesson).
        // The front row is a low wall instead: the mine edge still
        // reads, and bottom-row carts stay visible above it.
        const frontRow = y === board.rows - 1;
        const rockH = frontRow ? 0.45 : 1.2;
        const block = new THREE.Mesh(new THREE.BoxGeometry(CELL, rockH, CELL), rockMat);
        block.position.y = rockH / 2;
        block.castShadow = true; block.receiveShadow = true;
        view.group.add(block);
        const cap = new THREE.Mesh(new THREE.BoxGeometry(CELL + 0.06, 0.14, CELL + 0.06),
          new THREE.MeshStandardMaterial({ color: 0x2c1a0e, roughness: 1 }));
        cap.position.y = rockH + 0.06;
        cap.castShadow = true;
        view.group.add(cap);
      } else {
        const floor = new THREE.Mesh(floorGeo, floorMat);
        floor.rotation.x = -Math.PI / 2;
        floor.position.y = 0.01;
        floor.receiveShadow = true;
        view.group.add(floor);
        view.floor = floor;
      }
      if (t === '-' || t === '|' || t === '/' || t === '\\' || t === 's' || t === 'D' || t === 'd') {
        const rotY = t === '|' ? Math.PI / 2 : t === '/' ? Math.PI / 4 : t === '\\' ? -Math.PI / 4 : 0;
        if (t === 's') {
          // Switch: rails along the entry run + a points lever that
          // swings between the two exits + a switch stand with a
          // lantern showing the state.
          const sw = board.switches.find((s) => s.x === x && s.y === y);
          const entryRot = { E: 0, W: 0, N: Math.PI / 2, S: Math.PI / 2 }[sw ? sw.entry : 'E'];
          addRails(view, t, entryRot);
          const stand = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.09, 0.7, 8), brassDarkMat);
          stand.position.set(0.55, 0.35, 0.55);
          stand.castShadow = true;
          view.group.add(stand);
          const standLamp = new THREE.Mesh(
            new THREE.SphereGeometry(0.11, 10, 8),
            new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: 0xffc878, emissiveIntensity: 2 }),
          );
          standLamp.position.set(0.55, 0.78, 0.55);
          view.group.add(standLamp);
          view.standLamp = standLamp;
          const lever = new THREE.Group();
          lever.position.y = 0.12;
          const arm = new THREE.Mesh(new THREE.BoxGeometry(0.75, 0.07, 0.12), brassMat);
          arm.position.x = 0.35;
          arm.castShadow = true;
          lever.add(arm);
          const pivot = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 0.12, 10), brassDarkMat);
          pivot.position.y = 0.02;
          lever.add(pivot);
          view.group.add(lever);
          view.lever = lever;
          view.leverTarget = 0;
          view.switchDef = sw;
        } else if (t === 'D' || t === 'd') {
          // Depot: rails + a timber service platform, an anvil and
          // a tool rack — the only place brakes get serviced.
          addRails(view, t, t === 'd' ? Math.PI / 2 : 0);
          const deck = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.12, 0.7), timberMat);
          deck.position.set(0, 0.06, 0.55);
          deck.receiveShadow = true;
          view.group.add(deck);
          const anvil = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.22, 0.2),
            new THREE.MeshStandardMaterial({ color: 0x3a3a40, metalness: 0.7, roughness: 0.5 }));
          anvil.position.set(-0.3, 0.22, 0.55);
          anvil.castShadow = true;
          view.group.add(anvil);
          const rack = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.7, 0.08), brassDarkMat);
          rack.position.set(0.4, 0.35, 0.55);
          view.group.add(rack);
          view.depot = deck;
        } else {
          addRails(view, t, rotY);
        }
      }
      // Grade marker: a pulsing amber diamond on downhill cells
      // (pale teal on uphill) — the brake window, visible at a
      // glance. The diamond is symmetric: it marks the grade, and
      // the cart's own motion shows the direction.
      if (board.downhill.has(i) || board.uphill.has(i)) {
        const down = board.downhill.has(i);
        const gem = new THREE.Mesh(
          new THREE.BoxGeometry(0.42, 0.05, 0.42),
          new THREE.MeshStandardMaterial({
            color: down ? 0xe07840 : 0x4aa8b8,
            emissive: down ? 0xe07840 : 0x4aa8b8,
            emissiveIntensity: 0.8, roughness: 0.4,
          }),
        );
        gem.rotation.y = Math.PI / 4;
        gem.position.y = 0.1;
        view.group.add(gem);
        view.grade = gem;
        view.gradeDown = down;
      }
      if (t === 'A' || t === 'B' || t === 'C') {
        // Smelter: a brick furnace with a chimney and a glowing
        // mouth facing the track the cart arrives on. The mouth
        // flares and a lamp lights when its cart is delivered.
        const ore = board.smelterOre[i];
        const oreColor = ORE_COLORS[ore] || 0xe07840;
        const furnace = new THREE.Group();
        const brick = new THREE.MeshStandardMaterial({ color: 0x5a3a28, roughness: 0.95 });
        const body = new THREE.Mesh(new THREE.BoxGeometry(1.3, 1.1, 1.1), brick);
        body.position.y = 0.55;
        body.castShadow = true; body.receiveShadow = true;
        furnace.add(body);
        const chimney = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.3, 1.1, 10), brick);
        chimney.position.set(0.3, 1.5, -0.2);
        chimney.castShadow = true;
        furnace.add(chimney);
        // The mouth faces the neighboring track cell (the arrival side).
        let entryDir = 'W';
        const dirs = [[-1, 0, 'W'], [1, 0, 'E'], [0, -1, 'N'], [0, 1, 'S']];
        for (const [dx, dy, d] of dirs) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= board.cols || ny >= board.rows) continue;
          const nt = board.terrain[ny * board.cols + nx];
          if (['-', '|', '/', '\\', 's', 'D', 'd'].includes(nt)) { entryDir = d; break; }
        }
        const mouthRot = { W: 0, E: Math.PI, N: Math.PI / 2, S: -Math.PI / 2 }[entryDir];
        const mouth = new THREE.Mesh(
          new THREE.PlaneGeometry(0.7, 0.5),
          new THREE.MeshStandardMaterial({
            color: 0x1a0e06, emissive: oreColor, emissiveIntensity: 1.6,
            side: THREE.DoubleSide,
          }),
        );
        mouth.rotation.y = mouthRot;
        const mo = new THREE.Vector3(-0.66, 0.45, 0).applyAxisAngle(new THREE.Vector3(0, 1, 0), mouthRot);
        mouth.position.set(mo.x, mo.y, mo.z);
        furnace.add(mouth);
        const lamp = new THREE.Mesh(
          new THREE.SphereGeometry(0.14, 10, 8),
          new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: oreColor, emissiveIntensity: 0.25 }),
        );
        lamp.position.set(0.55, 1.25, 0.4);
        furnace.add(lamp);
        // Ore pile: grows at the smelter mouth when its cart is
        // delivered — progression visible in the world, not only in
        // the HUD (itch.io rule). Starts invisible, grows to a mound.
        const pile = new THREE.Mesh(
          new THREE.SphereGeometry(0.34, 12, 8),
          new THREE.MeshStandardMaterial({
            color: oreColor, emissive: oreColor, emissiveIntensity: 0.15,
            roughness: 0.9, metalness: 0.15,
          }),
        );
        const pileDir = new THREE.Vector3(mo.x, 0, mo.z).normalize();
        pile.position.set(pileDir.x * 1.05, 0.12, pileDir.z * 1.05);
        pile.scale.setScalar(0.001);
        pile.visible = false;
        pile.castShadow = true;
        furnace.add(pile);
        view.group.add(furnace);
        view.smelter = { group: furnace, mouth, lamp, pile, ore, entryDir };
      }
    }
  }
  // Carts: timber tubs with an ore load, four wheels and a lantern
  // that brightens at speed — the hero, custom-authored per ore.
  for (let i = 0; i < board.carts.length; i++) {
    const c = board.carts[i];
    const cart = new THREE.Group();
    const oreColor = ORE_COLORS[c.ore] || 0xe07840;
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.45, 0.62), cartTimberMat);
    body.position.y = 0.42;
    body.castShadow = true;
    cart.add(body);
    const rim = new THREE.Mesh(new THREE.BoxGeometry(1.12, 0.08, 0.7), brassDarkMat);
    rim.position.y = 0.66;
    cart.add(rim);
    const load = new THREE.Mesh(
      new THREE.BoxGeometry(0.85, 0.22, 0.45),
      new THREE.MeshStandardMaterial({ color: oreColor, metalness: 0.4, roughness: 0.5, emissive: oreColor, emissiveIntensity: 0.15 }),
    );
    load.position.y = 0.72;
    load.castShadow = true;
    cart.add(load);
    const wheelGeo = new THREE.CylinderGeometry(0.16, 0.16, 0.08, 12);
    const wheelMat = new THREE.MeshStandardMaterial({ color: 0x2a2a30, metalness: 0.8, roughness: 0.4 });
    for (const [wx, wz] of [[-0.35, -0.3], [0.35, -0.3], [-0.35, 0.3], [0.35, 0.3]]) {
      const wheel = new THREE.Mesh(wheelGeo, wheelMat);
      wheel.rotation.x = Math.PI / 2;
      wheel.position.set(wx, 0.16, wz);
      cart.add(wheel);
    }
    const post = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.05, 0.5, 8), brassDarkMat);
    post.position.set(0.42, 0.9, 0.28);
    cart.add(post);
    const lantern = new THREE.Mesh(
      new THREE.SphereGeometry(0.11, 10, 8),
      new THREE.MeshStandardMaterial({ color: 0x2a1a08, emissive: 0xffc878, emissiveIntensity: 0.8 }),
    );
    lantern.position.set(0.42, 1.2, 0.28);
    cart.add(lantern);
    const w = cellToWorld(board, c.x, c.y);
    cart.position.set(w.x, 0, w.z);
    cart.rotation.y = { E: 0, N: Math.PI / 2, S: -Math.PI / 2, W: Math.PI }[c.dir] || 0;
    boardGroup.add(cart);
    cartViews[i] = { group: cart, body, load, lantern, def: c };
  }
  currentBoard = board;
  frameCamera(board);
}

// Frame the board in the live viewport: the fit uses the CURRENT
// window size, so a resize re-frames instead of cropping. Elevation
// 54° keeps the rows readable, and the board fits to ~80% of the
// width / ~70% of the projected height so the HUD (top) and toolbar
// (bottom) overlays never cover a row (Harborlight M2 lesson).
function frameCamera(board) {
  if (!camera) return;
  const boardW = board.cols * CELL;
  const projH = board.rows * CELL * 0.62 + 1.5; // foreshortened depth + walls
  const tanHalf = Math.tan(THREE.MathUtils.degToRad(25)); // 50° vertical FOV
  const aspect = window.innerWidth / window.innerHeight;
  const dW = (boardW / 0.80) / (2 * tanHalf * aspect);
  const dH = (projH / 0.70) / (2 * tanHalf);
  const dist = Math.max(dW, dH);
  const elev = THREE.MathUtils.degToRad(54);
  camBase.set(0, dist * Math.sin(elev), dist * Math.cos(elev));
  camTarget.set(0, 0, 0);
  camera.position.copy(camBase);
  camera.lookAt(camTarget);
}

// Sync visuals from the run state (called after every act and once
// per frame for continuous motion).
function syncLevelView(run, dt) {
  if (!run || !boardGroup) return;
  const board = run.board;
  state.cartPulse += (dt || 0.016) * 2.2;
  const pulse = 0.7 + Math.sin(state.cartPulse) * 0.3;
  for (let i = 0; i < cellViews.length; i++) {
    const v = cellViews[i];
    if (!v) continue;
    if (v.lever && v.switchDef) {
      const sw = run.switches.find((s) => s.x === v.switchDef.x && s.y === v.switchDef.y);
      if (sw) {
        const exit = sw.exits[sw.state];
        const target = { E: 0, N: Math.PI / 2, S: -Math.PI / 2, W: Math.PI }[exit] || 0;
        let d = target - v.lever.rotation.y;
        while (d > Math.PI) d -= Math.PI * 2;
        while (d < -Math.PI) d += Math.PI * 2;
        v.lever.rotation.y += d * Math.min(1, (dt || 0.016) * 10);
        if (v.standLamp) v.standLamp.material.emissiveIntensity = sw.state === 'A' ? 2.6 : 1.2;
      }
    }
    if (v.grade) {
      v.grade.material.emissiveIntensity = 0.6 + pulse * 0.5;
    }
    if (v.smelter) {
      const ore = v.smelter.ore;
      const delivered = run.carts.some((c) => c.ore === ore && c.delivered);
      v.smelter.mouth.material.emissiveIntensity = delivered ? 4 : 1.4 + Math.sin(state.cartPulse * 1.3) * 0.4;
      v.smelter.lamp.material.emissiveIntensity = delivered ? 3 : 0.25;
      // The ore pile grows in over ~a second once its cart is in.
      if (v.smelter.pile) {
        const target = delivered ? 1 : 0.001;
        const cur = v.smelter.pile.scale.x;
        const next = cur + (target - cur) * Math.min(1, (dt || 0.016) * 4);
        v.smelter.pile.scale.set(next, Math.max(0.001, next * 0.5), next);
        v.smelter.pile.visible = next > 0.03;
      }
    }
  }
  // Carts glide to their cells (they advance one cell per tick).
  for (let i = 0; i < cartViews.length; i++) {
    const cv = cartViews[i];
    const c = run.carts[i];
    const w = cellToWorld(board, c.x, c.y);
    const k = Math.min(1, (dt || 0.016) * 6);
    cv.group.position.x += (w.x - cv.group.position.x) * k;
    cv.group.position.z += (w.z - cv.group.position.z) * k;
    // Rattle on the rails; the lantern brightens at speed.
    cv.group.position.y = Math.abs(Math.sin(state.cartPulse * 3 + i * 1.7)) * 0.03;
    const targetRot = { E: 0, N: Math.PI / 2, S: -Math.PI / 2, W: Math.PI }[c.dir] || 0;
    let dr = targetRot - cv.group.rotation.y;
    while (dr > Math.PI) dr -= Math.PI * 2;
    while (dr < -Math.PI) dr += Math.PI * 2;
    cv.group.rotation.y += dr * Math.min(1, (dt || 0.016) * 10);
    cv.lantern.material.emissiveIntensity = c.delivered ? 0.3 : (c.speed >= 2 ? 2.6 : 0.8) + Math.sin(state.cartPulse * 1.7 + i) * 0.2;
    cv.group.visible = !c.lost;
    cv.load.visible = !c.delivered;
  }
  if (waterTex) {
    state.dustPhase += (dt || 0.016) * 0.05;
    waterTex.offset.y = state.dustPhase;
    waterTex.offset.x = state.dustPhase * 0.6;
  }
}

// ------------------------------------------------------------------ particles / pops
function spawnBurst(pool, x, y, n, spread = 0.8, up = 1.2, life = 0.8, size = 0.5) {
  if (!pool) return 0;
  let spawned = 0;
  const w = state.run ? cellToWorld(state.run.board, x, y) : { x: 0, z: 0 };
  for (const spr of pool) {
    if (spawned >= n) break;
    if (spr.userData.life > 0) continue;
    spr.visible = true;
    spr.position.set(w.x + (Math.random() - 0.5) * 0.4, 0.4, w.z + (Math.random() - 0.5) * 0.4);
    spr.userData.vel.set((Math.random() - 0.5) * spread, Math.random() * up + 0.4, (Math.random() - 0.5) * spread);
    spr.userData.life = life * (0.7 + Math.random() * 0.6);
    spr.userData.max = spr.userData.life;
    spr.userData.grow = size * (0.8 + Math.random() * 0.5);
    spr.scale.setScalar(spr.userData.grow * 0.4);
    spr.material.opacity = 0.95;
    spawned++;
  }
  return spawned;
}
function updateParticles(pool, dt) {
  if (!pool) return 0;
  let alive = 0;
  for (const spr of pool) {
    if (spr.userData.life <= 0) continue;
    spr.userData.life -= dt;
    if (spr.userData.life <= 0) { spr.visible = false; spr.material.opacity = 0; continue; }
    alive++;
    spr.position.addScaledVector(spr.userData.vel, dt);
    spr.userData.vel.y -= dt * 1.4;
    spr.userData.vel.multiplyScalar(1 - dt * 1.2);
    const frac = spr.userData.life / spr.userData.max;
    spr.material.opacity = 0.95 * frac;
    spr.scale.setScalar(spr.userData.grow * (1.4 - frac * 0.6));
  }
  return alive;
}
function sparkAlive() { return (sparkPool || []).filter((s) => s.userData.life > 0).length; }
function dustAlive() { return (dustPool || []).filter((s) => s.userData.life > 0).length; }
function showPop(text, x, y, cls = 'pop-info') {
  const pops = $('pops');
  const el = document.createElement('div');
  el.className = `pop ${cls}`;
  el.textContent = text;
  const w = state.run ? cellToWorld(state.run.board, x, y) : { x: 0, z: 0 };
  // Project the cell to screen space for the pop.
  const v = new THREE.Vector3(w.x, 1.2, w.z).project(camera);
  el.style.left = `${(v.x * 0.5 + 0.5) * window.innerWidth}px`;
  el.style.top = `${(-v.y * 0.5 + 0.5) * window.innerHeight}px`;
  pops.appendChild(el);
  setTimeout(() => el.remove(), 950);
}
let toastTimer = null;
let toastKind = 'info'; // 'denial' | 'info' — a denial cue clears the
// moment the player picks another tool (M2 carryover: the reason was
// named, then the player moved on — it must not outstay its welcome).
function hideToast() {
  $('hud-toast').classList.add('hidden');
  state.toastUntil = 0;
  toastKind = 'info';
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
}
function showToast(text, ms = 2600, kind = 'info') {
  const t = $('hud-toast');
  t.textContent = text;
  t.classList.remove('hidden');
  toastKind = kind;
  state.toastUntil = performance.now() + ms;
  // Belt and braces: the rAF loop also hides the toast at expiry,
  // but expiry must not depend on the loop — a throttled or
  // occluded tab stops rAF and the toast would sit forever. A
  // wall-clock timer owns the deadline; the loop is the backup.
  // A new toast replaces the old timer, never stacks one.
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, ms);
  $('sr-status').textContent = text;
}
function applyFeel(fb) {
  if (!fb) return;
  state.trauma = Math.min(1, state.trauma + fb.trauma);
  if (fb.hitStop) state.hitStopUntil = performance.now() + fb.hitStop * 1000;
  if (fb.flash && settings.flash !== false) {
    state.flashT = fb.flash;
    const el = $('hit-flash');
    el.style.opacity = String(fb.flash);
    setTimeout(() => { el.style.opacity = '0'; }, 120);
  }
}
function fireFx(name, opts = {}) {
  const fb = FEEDBACK[name] || FEEDBACK.wait;
  applyFeel(fb);
  fxCounts[name] = (fxCounts[name] || 0) + 1;
  const run = state.run;
  if (run && opts.cell) {
    if (name === 'deliver' || name === 'clear' || name === 'switch') {
      spawnBurst(sparkPool, opts.cell.x, opts.cell.y, fb.particles, 0.7, 1.4, 0.9, 0.55);
    } else if (name === 'derailed' || name === 'crash' || name === 'overshoot' || name === 'wrong') {
      spawnBurst(dustPool, opts.cell.x, opts.cell.y, fb.particles, 1.1, 1.6, 0.9, 0.7);
    } else if (name === 'denied') {
      spawnBurst(sparkPool, opts.cell.x, opts.cell.y, fb.particles, 0.4, 0.8, 0.5, 0.4);
    } else {
      spawnBurst(sparkPool, opts.cell.x, opts.cell.y, fb.particles, 0.7, 1.2, 0.7, 0.5);
    }
  }
  if (opts.pop && run) {
    const c = opts.cell || { x: Math.floor(run.board.cols / 2), y: Math.floor(run.board.rows / 2) };
    showPop(opts.pop, c.x, c.y, opts.popCls || 'pop-info');
  }
  if (fb.sfx) playSfx(fb.sfx);
}

// ------------------------------------------------------------------ HUD
function fmtTime(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}
function updateHud() {
  const run = state.run;
  if (!run) return;
  const board = run.board;
  $('hud-level').textContent = `Level ${board.id} — ${board.name}`;
  $('hud-time').textContent = `Time ${fmtTime(state.runTime)}`;
  $('hud-score').textContent = `Score ${run.score}`;
  $('hud-actions').textContent = `Turns ${run.turn} · par ${board.parActions}`;
  const left = board.budget - run.turn;
  const turnsEl = $('hud-turns');
  turnsEl.textContent = `TURNS ${left}`;
  turnsEl.classList.toggle('low', left <= 3 && run.phase === 'playing');
  $('hud-turns-fill').style.width = `${Math.max(0, (left / board.budget) * 100)}%`;
  $('hud-turns-fill').classList.toggle('low', left <= 3);
  // Wear board: one gauge per cart (brakes left / max). A cart whose
  // wear cannot pay one more pull reads WORN — she cannot be braked.
  const wear = $('hud-wear-pips');
  wear.innerHTML = '';
  board.carts.forEach((c, i) => {
    const rc = run.carts[i];
    const worn = !rc.delivered && !rc.lost && rc.wear < brakeCost(rc);
    const wrap = document.createElement('span');
    wrap.className = `cart-entry${worn ? ' worn' : ''}${rc.delivered ? ' delivered' : ''}`;
    wrap.title = `${c.name}: brakes ${rc.wear}/${c.wearMax}, ${c.load} load, speed ${rc.speed}, due turn ${c.deadline}${rc.delivered ? ', delivered' : ''}${worn ? ' — brakes worn out, she cannot be braked' : ''}`;
    for (let g = 0; g < c.wearMax; g++) {
      const pip = document.createElement('span');
      pip.className = `wear-pip${g < rc.wear ? ' full' : ''}${rc.delivered ? ' delivered' : ''}`;
      wrap.appendChild(pip);
    }
    const dl = document.createElement('span');
    dl.className = 'cart-dl';
    dl.textContent = ` ${c.name} ${rc.wear}/${c.wearMax}${worn ? ' · worn' : ''}${rc.delivered ? ' · delivered' : ''}`;
    wrap.appendChild(dl);
    wear.appendChild(wrap);
    if (i < board.carts.length - 1) {
      const sep = document.createElement('span');
      sep.className = 'cart-sep';
      sep.textContent = '·';
      wear.appendChild(sep);
    }
  });
  // Order board: ore + turns left on the deadline + state per cart.
  // The deadline reads as pressure ("due in N"), urgent inside 3.
  const orders = $('hud-carts-pips');
  orders.innerHTML = '';
  board.carts.forEach((c, i) => {
    const rc = run.carts[i];
    const left = c.deadline - run.turn;
    const urgent = !rc.delivered && !rc.lost && left <= 3;
    const wrap = document.createElement('span');
    wrap.className = `cart-entry${urgent ? ' urgent' : ''}${rc.delivered ? ' delivered' : ''}${rc.lost ? ' lost' : ''}`;
    const dot = document.createElement('span');
    dot.className = `ore-dot ore-${c.ore}${rc.delivered ? ' delivered' : ''}${rc.lost ? ' lost' : ''}`;
    wrap.appendChild(dot);
    const dl = document.createElement('span');
    dl.className = 'cart-dl';
    dl.textContent = ` ${ORE_NAMES[c.ore]} ${rc.delivered ? 'delivered' : rc.lost ? 'lost' : left > 0 ? `due in ${left}` : 'due now'}`;
    wrap.appendChild(dl);
    orders.appendChild(wrap);
    if (i < board.carts.length - 1) {
      const sep = document.createElement('span');
      sep.className = 'cart-sep';
      sep.textContent = '·';
      orders.appendChild(sep);
    }
  });
  $('hud-hint').textContent = board.hint;
  document.body.classList.toggle('low-turns', left <= 3 && run.phase === 'playing' && !state.demo);
  // Tool buttons: selected state.
  const toolBtns = {
    switch: $('tool-switch'), brake: $('tool-brake'),
    shunt: $('tool-shunt'), wait: $('tool-wait'),
  };
  for (const [t, btn] of Object.entries(toolBtns)) {
    btn.classList.toggle('selected', state.tool === t);
    btn.setAttribute('aria-pressed', String(state.tool === t));
  }
  $('hud-cursor').textContent = cursorReadoutText();
}
const DIR_NAMES = { N: 'north', E: 'east', S: 'south', W: 'west' };
function cellStateText(run, x, y) {
  const board = run.board;
  if (x < 0 || y < 0 || x >= board.cols || y >= board.rows) return 'Off the workings';
  const t = board.terrain[y * board.cols + x];
  // A cart standing here is the first thing to name.
  const ci = run.carts.findIndex((c) => c.x === x && c.y === y && !c.delivered && !c.lost);
  if (ci >= 0) {
    const c = run.carts[ci];
    return `${c.name} cart — ${c.load} ${ORE_NAMES[c.ore]} load, speed ${c.speed}, brakes ${c.wear}/${c.wearMax}, due turn ${c.deadline}, rolling ${DIR_NAMES[c.dir]}`;
  }
  const di = run.carts.findIndex((c) => c.x === x && c.y === y && c.delivered);
  if (di >= 0) {
    const c = run.carts[di];
    return `${c.name} cart — delivered to the ${ORE_NAMES[c.ore]} smelter`;
  }
  const sw = run.switches.find((s) => s.x === x && s.y === y);
  if (sw) {
    const exit = sw.exits[sw.state];
    return `Points — throwing ${DIR_NAMES[exit]} (${sw.state}) · use SWITCH here to throw them`;
  }
  if (t === 'A' || t === 'B' || t === 'C') {
    const ore = board.smelterOre[y * board.cols + x];
    const cart = board.carts.find((c) => c.ore === ore);
    const delivered = cart && run.carts[board.carts.indexOf(cart)].delivered;
    return `${ORE_NAMES[ore]} smelter — the ${cart ? cart.name : ore} cart is due here${delivered ? ' (delivered)' : ''}`;
  }
  if (t === 'D' || t === 'd') return 'Depot — brakes serviced here';
  if (t === '/' || t === '\\') {
    const grade = board.downhill.has(y * board.cols + x) ? ' — downhill grade' : board.uphill.has(y * board.cols + x) ? ' — uphill grade' : '';
    return `Brass rail — a bend${grade}`;
  }
  if (t === '-' || t === '|') {
    const grade = board.downhill.has(y * board.cols + x) ? ' — downhill grade' : board.uphill.has(y * board.cols + x) ? ' — uphill grade' : '';
    return `Brass rail${grade}`;
  }
  if (t === '#') return 'Solid rock';
  return 'Open ground';
}
function cursorReadoutText() {
  const run = state.run;
  if (!run || state.demo) return '';
  // The readout names state.cursor — the same cell the ring sits
  // on. It used to name hoverCell in Harborlight, which went stale
  // the moment the keyboard moved the cursor.
  const cell = state.cursor;
  const col = String.fromCharCode(65 + cell.x);
  const toolName = { switch: 'SWITCH', brake: 'BRAKE', shunt: 'SHUNT', wait: 'WAIT' }[state.tool];
  return `Cursor ${col}${cell.y + 1} · ${cellStateText(run, cell.x, cell.y)} · ${toolName} ready`;
}
function feelInfo() {
  return {
    fxCounts: { ...fxCounts },
    sparkAlive: sparkAlive(),
    dustAlive: dustAlive(),
    trauma: state.trauma,
    flashT: state.flashT,
    shakeSetting: (settings.shake ?? 100) / 100,
    flashEnabled: settings.flash !== false,
    cartsDelivered: state.cartsDelivered,
    cartPulse: state.cartPulse,
    dustPhase: state.dustPhase,
    cursor: { ...state.cursor },
    cursorReadout: cursorReadoutText(),
    tool: state.tool,
    lastDenied: state.lastDenied,
    denialMarkerVisible: !!(denialMarker && denialMarker.visible),
    cartsVisible: cartViews.filter((v) => v.group.visible).length,
    smeltersLit: state.run ? state.run.carts.filter((c) => c.delivered).length : 0,
    // Ore-pile growth per smelter cell (0 = none, 1 = full mound) —
    // the world-visible twin of the delivery count.
    orePiles: cellViews.filter((v) => v && v.smelter).map((v) => +(v.smelter.pile ? v.smelter.pile.scale.x : 0).toFixed(2)),
    toastVisible: !$('hud-toast').classList.contains('hidden'),
    lowTurns: !!(state.run && !state.demo && (state.run.board.budget - state.run.turn) <= 3 && state.run.phase === 'playing'),
  };
}

// ------------------------------------------------------------------ screens
const SCREENS = ['menu', 'levels', 'howto', 'settings', 'pause', 'complete', 'gameover'];
function showScreen(name) {
  for (const s of SCREENS) $(s).classList.toggle('hidden', s !== name);
  const inGame = name === null;
  $('hud').classList.toggle('hidden', !inGame && name !== 'pause');
  // A toast is gameplay feedback — it never survives a screen
  // change (the toast lives outside #hud, so hiding the HUD alone
  // would leave it painted over menus).
  hideToast();
}
function pushScreen(name) {
  state.screenStack.push(name);
  showScreen(name);
  const focusId = {
    menu: 'btn-play', levels: 'btn-levels-back', howto: 'btn-howto-close',
    settings: 'btn-settings-close', pause: 'btn-resume',
    complete: 'btn-next', gameover: 'btn-retry',
  }[name];
  if (focusId) setTimeout(() => { const el = $(focusId); if (el) el.focus(); }, 30);
}
function popScreen() {
  state.screenStack.pop();
  const top = state.screenStack[state.screenStack.length - 1];
  if (top) showScreen(top);
  else showScreen(null);
}
function resetScreens(name) {
  state.screenStack = name ? [name] : [];
  showScreen(name);
}

function renderLevelCards() {
  const grid = $('level-grid');
  grid.innerHTML = '';
  for (const board of LEVELS) {
    const unlocked = isLevelUnlocked(save, board.id) || urlUnlock;
    const best = save.best[board.id];
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'level-card';
    card.disabled = !unlocked;
    const sysTxt = board.id === 3 ? 'three carts · deadlines' : board.id === 2 ? 'heavy load · depot' : 'first seam';
    card.innerHTML = unlocked
      ? `${best ? '<span class="card-flag">⚑</span> ' : ''}Level ${board.id} — ${board.name} · ${board.cols}×${board.rows} · ${board.carts.length} cart${board.carts.length === 1 ? '' : 's'} · par ${board.parActions} · ${sysTxt}${best ? ` · Best ${best.score} <span class="card-rank">RANK ${best.rank || ''}</span>` : ''}`
      : `Level ${board.id} — Locked`;
    card.addEventListener('click', () => { playSfx('ui'); startLevelById(board.id); });
    grid.appendChild(card);
  }
  $('levels-hint').textContent = 'Deliver every cart to unlock the next level. Ranks: S within 1 turn of par · A within 4 · B any clear.';
}

function updateMenuLines() {
  const cleared = Object.keys(save.best).length;
  $('menu-best').textContent = cleared > 0
    ? `${cleared} of ${LEVELS.length} levels cleared — best scores saved per level.`
    : `${LEVELS.length} levels to clear. Throw the points, brake the grades, deliver the ore.`;
}

function nextUnclearedId() {
  for (const board of LEVELS) {
    if (!save.best[board.id]) return board.id;
  }
  return LEVELS.length;
}

// ------------------------------------------------------------------ game flow
function startDemo() {
  state.demo = true;
  state.demoLevel = 1;
  startDemoLevel(1);
}
function startDemoLevel(id) {
  const run = startRun(id);
  if (!run) return;
  state.run = run;
  state.demoLevel = id;
  state.demoPath = run.board.parPath || [];
  state.demoIndex = 0;
  state.demoNextAt = performance.now() + 700;
  state.cartsDelivered = 0;
  buildLevelView(run.board);
}
function startLevelById(id) {
  const run = startRun(id);
  if (!run) return false;
  state.demo = false;
  state.levelId = id;
  state.run = run;
  state.phase = 'playing';
  state.runTime = 0;
  state.autopilot = false;
  state.autoIndex = 0;
  state.cartsDelivered = 0;
  // A fresh level never inherits the last level's denial X.
  if (denialMarker) denialMarker.visible = false;
  prevScore = run.score;
  state.cursor = { x: run.board.carts[0].x, y: run.board.carts[0].y };
  buildLevelView(run.board);
  resetScreens(null);
  updateHud();
  ensureAudio();
  startMusic();
  // Name only: the hint already sits in the HUD at the top, and a
  // full-hint toast is tall enough to cover the board's bottom rows
  // for its whole 4.2s (Harborlight M2 lesson).
  showToast(`${run.board.name}`, 2000);
  return true;
}
function restartLevel() {
  if (state.demo || !state.run) return;
  const id = state.levelId;
  startLevelById(id);
  fireFx('restart');
  showToast('Level reset — fresh carts, full budget.', 1400);
}
function quitToMenu() {
  document.body.classList.remove('low-turns');
  state.phase = 'menu';
  state.autopilot = false;
  resetScreens('menu');
  renderLevelCards();
  updateMenuLines();
  startDemo();
}
function pauseGame() {
  if (state.phase !== 'playing') return;
  state.phase = 'pause';
  stopMusic(); // the mine holds its breath
  pushScreen('pause');
}
function resumeGame() {
  if (state.phase !== 'pause') return;
  state.phase = 'playing';
  state.screenStack = [];
  showScreen(null);
  startMusic();
}

function onRunEnd() {
  document.body.classList.remove('low-turns');
  const run = state.run;
  if (run.phase === 'won') {
    fireFx('clear', { pop: `+${run.score}`, cell: { x: Math.floor(run.board.cols / 2), y: Math.floor(run.board.rows / 2) } });
    const rank = rankFor(run);
    recordBest(save, run.board.id, { score: run.score, turns: run.turn, rank, won: true });
    persistSave();
    state.phase = 'complete';
    hideToast();
    $('complete-title').textContent = `${run.board.name} — Shift Complete`;
    $('complete-score').textContent = `Score ${run.score}`;
    const p = run.scoreParts;
    $('complete-parts').textContent = `Clear ${p.clear} + Carts ${p.carts} + Turns spare ${p.spare} = ${run.score}`;
    $('complete-detail').textContent = `Delivered in ${run.turn} turns (par ${run.board.parActions}) with ${run.board.budget - run.turn} turns to spare. ${run.board.carts.length} cart${run.board.carts.length === 1 ? '' : 's'} safe at the smelters.`;
    $('complete-rank').textContent = `RANK ${rank}`;
    $('btn-next').disabled = run.board.id >= LEVELS.length;
    pushScreen('complete');
  } else if (run.phase === 'lost') {
    // The 'late' bundle already fired in doAct (large tier) — it IS
    // the fail feedback for a missed deadline; firing 'fail' on top
    // would double a large tier. Derailed/overshoot/wrong/crash
    // losses escalate from their warning bundle into 'fail' here.
    if (run.failReason !== 'late') fireFx('fail');
    stopMusic(); // the music dies with the shift
    state.phase = 'gameover';
    hideToast();
    if (run.failReason === 'derailed') {
      $('gameover-title').textContent = 'A Cart Ran Off the Rails';
      $('gameover-detail').textContent = 'A cart rolled fast into the points or a bend and derailed. Brake her on the grade the turn after she rolls onto it — a brake only bites at speed.';
    } else if (run.failReason === 'overshoot') {
      $('gameover-title').textContent = 'A Cart Overshot Her Smelter';
      $('gameover-detail').textContent = 'A cart rolled into her smelter at speed and ran straight past it. Brake her on the last grade before the smelter.';
    } else if (run.failReason === 'wrong') {
      $('gameover-title').textContent = 'A Cart Reached the Wrong Smelter';
      $('gameover-detail').textContent = 'A cart rolled into a smelter for another ore. Throw the points so every cart reaches her own smelter — the order board is the clock.';
    } else if (run.failReason === 'crash') {
      $('gameover-title').textContent = 'Two Carts Collided';
      $('gameover-detail').textContent = 'Two carts met on the same cell. Shunt one cart to a siding to stagger them — a held cart waits one tick while the others advance.';
    } else if (run.failReason === 'late') {
      $('gameover-title').textContent = 'A Cart Missed Her Order';
      $('gameover-detail').textContent = 'A cart missed her delivery deadline. Deliver the due cart first — the order board is the clock.';
    } else {
      $('gameover-title').textContent = 'The Shift Ended';
      $('gameover-detail').textContent = `The turn budget ran out with carts still at sea. Set the points up first, then brake the grades — chasing the carts loses.`;
    }
    pushScreen('gameover');
  }
}

function doAct(tool, x, y) {
  if (!state.run || state.demo) return false;
  if (state.phase !== 'playing') return false;
  const run = state.run;
  const beforeDelivered = run.carts.map((c) => c.delivered);
  const ok = simAct(run, tool, x, y);
  if (!ok) {
    state.lastDenied = run.deniedReason;
    const cellOk = typeof x === 'number' && typeof y === 'number' && x >= 0 && y >= 0 && x < run.board.cols && y < run.board.rows;
    if (cellOk && denialMarker) {
      const w = cellToWorld(run.board, x, y);
      denialMarker.position.set(w.x, 0.5, w.z);
      denialMarker.visible = true;
      denialMarkerT = 0.6;
    }
    fireFx('denied', { cell: cellOk ? { x, y } : null });
    playSfx(`denied-${run.deniedReason}`);
    showToast(deniedText(tool, run.deniedReason), 2200, 'denial');
    updateHud();
    return false;
  }
  state.lastDenied = null;
  // A successful act clears the denial toast at once (Harborlight
  // M2 fix: the old toast used to sit for its full 2.2s after
  // later good acts) — and the amber X marker with it, so a refused
  // cell never keeps its X into the next good act or the next level.
  hideToast();
  if (denialMarker) denialMarker.visible = false;
  const ev = run.lastEvent || {};
  // Carts delivered count (music lifts with it).
  state.cartsDelivered = run.carts.filter((c) => c.delivered).length;
  // Feedback by what happened this tick. kind is the applied
  // action ('switch'/'brake'/'shunt'/'wait') — FEEDBACK has one per kind.
  fireFx(ev.kind || tool, { cell: ev.kind === 'wait' ? null : { x, y } });
  if (ev.delivered && ev.delivered.length) {
    for (const di of ev.delivered) {
      const c = run.board.carts[di];
      fireFx('deliver', { cell: { x: c.x, y: c.y } });
      showPop(`${c.name.toUpperCase()} DELIVERED!`, c.x, c.y, 'pop-good');
    }
  }
  if (ev.lost && ev.lost.length) {
    for (const l of ev.lost) {
      const c = run.board.carts[l.cart];
      const cell = c ? { x: c.x, y: c.y } : { x: Math.floor(run.board.cols / 2), y: Math.floor(run.board.rows / 2) };
      const popText = { derailed: 'DERAILED!', overshoot: 'OVERSHOT!', wrong: 'WRONG SMELTER!', crash: 'CRASH!' }[l.reason] || 'LOST!';
      fireFx(l.reason, { cell, pop: popText, popCls: 'pop-bad' });
      showToast(
        { derailed: 'A cart ran off the rails.', overshoot: 'A cart overshot her smelter.', wrong: 'A cart reached the wrong smelter.', crash: 'Two carts collided.' }[l.reason] || 'A cart was lost.',
        2600,
      );
      break; // one loss toast per tick — the first loss is the story
    }
  }
  if (run.phase === 'lost' && run.failReason === 'late') {
    // The 'late' bundle fires here (large tier); onRunEnd skips
    // 'fail' for late, so the moment is felt once, not twice.
    fireFx('late', { cell: { x: run.board.carts[0].x, y: run.board.carts[0].y }, pop: 'TOO LATE!', popCls: 'pop-bad' });
    showToast('A cart missed her delivery deadline. Deliver the due cart first.', 2600);
  }
  // A cart whose brakes just hit zero gets a warning: the depot is
  // the only service.
  run.carts.forEach((c, i) => {
    if (!beforeDelivered[i] && !c.delivered && !c.lost && c.wear === 0) {
      showToast(`${c.name}'s brakes are worn out — service them at the depot.`, 2200);
    }
  });
  if (run.score > prevScore) {
    const gained = run.score - prevScore;
    if (gained > 0 && ev.delivered && ev.delivered.length) {
      const c = run.board.carts[ev.delivered[0]];
      showPop(`+${gained}`, c.x, c.y, 'pop-good');
    }
  }
  prevScore = run.score;
  if (run.board.budget - run.turn === 3 && run.phase === 'playing') playSfx('lowturns');
  updateHud();
  syncLevelView(run, 0.016);
  if (run.phase !== 'playing') onRunEnd();
  return true;
}

// ------------------------------------------------------------------ input
const raycaster = new THREE.Raycaster();
const pointerNDC = new THREE.Vector2();
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
function pickCell(clientX, clientY) {
  if (!state.run || !renderer) return null;
  pointerNDC.set((clientX / window.innerWidth) * 2 - 1, -(clientY / window.innerHeight) * 2 + 1);
  raycaster.setFromCamera(pointerNDC, camera);
  const hit = new THREE.Vector3();
  if (!raycaster.ray.intersectPlane(groundPlane, hit)) return null;
  const cell = worldToCell(state.run.board, hit.x, hit.z);
  if (cell.x < 0 || cell.y < 0 || cell.x >= state.run.board.cols || cell.y >= state.run.board.rows) return null;
  return cell;
}
function setTool(t) {
  // Picking another tool moves on from a denial cue (M2 carryover).
  if (toastKind === 'denial') hideToast();
  state.tool = t;
  updateHud();
  playSfx('ui');
}
function toolButton(t) {
  // Clicking the already-picked tool acts with it at the cursor —
  // the M2 playtest gap was that buttons only selected and nothing
  // on screen said so. A first click on the default tool acts at the
  // starting cursor (a named, free denial if there is nothing to act
  // on); the flow line under the tools says this. WAIT already acts
  // at once, so it keeps its own handler.
  if (state.tool === t && state.phase === 'playing' && !state.demo && state.run) {
    doAct(t, state.cursor.x, state.cursor.y);
    return;
  }
  setTool(t);
}
const TOOL_ORDER = ['switch', 'brake', 'shunt', 'wait'];
function cycleTool() {
  const i = TOOL_ORDER.indexOf(state.tool);
  setTool(TOOL_ORDER[(i + 1) % TOOL_ORDER.length]);
}
function onPointerMove(e) {
  if (!state.run || state.demo || state.phase !== 'playing') { hoverCell = null; return; }
  // M4 (stale-denial fix): only the canvas itself moves the cursor
  // or acts. This listener is window-level, so a pointer over a HUD
  // button used to raycast onto the board and move the cursor — the
  // M2 "cursor jump" watch item — and a pointerdown on a button
  // fired a stray act/denial, the stale toast seen live in M2/M3.
  if (!renderer || e.target !== renderer.domElement) { hoverCell = null; return; }
  hoverCell = pickCell(e.clientX, e.clientY);
  if (hoverCell) state.cursor = { ...hoverCell };
  updateHud();
}
function onPointerDown(e) {
  if (!state.run || state.demo || state.phase !== 'playing') return;
  if (!renderer || e.target !== renderer.domElement) return;
  const cell = pickCell(e.clientX, e.clientY);
  if (!cell) return;
  state.cursor = { ...cell };
  doAct(state.tool, cell.x, cell.y);
}
function onKey(e) {
  const run = state.run;
  const inGame = state.screenStack.length === 0 && state.phase === 'playing' && !state.demo;
  if (e.key === 'Escape') {
    if (state.screenStack.length > 1) { popScreen(); return; }
    if (state.phase === 'playing') { pauseGame(); return; }
    return;
  }
  if (e.key === 'm' || e.key === 'M') { toggleMute(); return; }
  if (!inGame) {
    if ((e.key === 'Enter' || e.key === ' ') && state.phase === 'pause') { resumeGame(); }
    return;
  }
  const k = e.key.toLowerCase();
  if (e.key === 'ArrowUp' || k === 'w') { state.cursor.y = Math.max(0, state.cursor.y - 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'ArrowDown' || k === 's') { state.cursor.y = Math.min(run.board.rows - 1, state.cursor.y + 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'ArrowLeft' || k === 'a') { state.cursor.x = Math.max(0, state.cursor.x - 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'ArrowRight' || k === 'd') { state.cursor.x = Math.min(run.board.cols - 1, state.cursor.x + 1); updateHud(); e.preventDefault(); return; }
  if (e.key === 'Enter') { doAct(state.tool, state.cursor.x, state.cursor.y); return; }
  if (e.key === ' ') { doAct('wait'); e.preventDefault(); return; }
  if (k === '1') setTool('switch');
  else if (k === '2') setTool('brake');
  else if (k === '3') setTool('shunt');
  else if (e.key === 'Tab') { cycleTool(); e.preventDefault(); }
  else if (k === 'r') restartLevel();
  else if (k === 'p') pauseGame();
}

// ------------------------------------------------------------------ hook (tests + deep links)
function layoutInfo() {
  return {
    version: VERSION,
    phase: state.phase,
    levelId: state.levelId,
    demo: state.demo,
    demoLevel: state.demoLevel,
    screenStack: [...state.screenStack],
    tool: state.tool,
    cursor: { ...state.cursor },
    hudVisible: !$('hud').classList.contains('hidden'),
    viewport: { w: window.innerWidth, h: window.innerHeight },
    aspect: window.innerWidth / window.innerHeight,
    portrait: window.innerWidth / window.innerHeight < 1,
    webglOk,
  };
}
window.__copper = {
  version: VERSION,
  levels() { return LEVELS.map((b) => ({ id: b.id, name: b.name, par: b.parActions, budget: b.budget })); },
  info() {
    const run = state.run;
    const base = {
      ...layoutInfo(),
      layout: layoutInfo(),
      run: run ? {
        turn: run.turn, phase: run.phase, failReason: run.failReason,
        score: run.score,
        carts: run.carts.map((c) => ({ x: c.x, y: c.y, dir: c.dir, speed: c.speed, wear: c.wear, wearMax: c.wearMax, ore: c.ore, load: c.load, name: c.name, deadline: c.deadline, delivered: c.delivered, lost: c.lost })),
        switches: run.switches.map((s) => ({ x: s.x, y: s.y, entry: s.entry, state: s.state, exits: { ...s.exits } })),
        deniedReason: run.deniedReason,
      } : null,
    };
    if (run) {
      // Flattened run fields for tests.
      Object.assign(base, {
        turn: run.turn, turnsLeft: run.board.budget - run.turn,
        failReason: run.failReason, score: run.score,
        carts: run.carts.map((c) => ({ x: c.x, y: c.y, dir: c.dir, speed: c.speed, wear: c.wear, wearMax: c.wearMax, ore: c.ore, load: c.load, name: c.name, deadline: c.deadline, delivered: c.delivered, lost: c.lost })),
        switches: run.switches.map((s) => ({ x: s.x, y: s.y, entry: s.entry, state: s.state, exits: { ...s.exits } })),
        deniedReason: run.deniedReason,
        par: run.board.parActions, budget: run.board.budget,
      });
    }
    return base;
  },
  state: {
    get phase() { return state.phase; },
    get demo() { return state.demo; },
    get levelId() { return state.levelId; },
    get demoLevel() { return state.demoLevel; },
    get screenStack() { return [...state.screenStack]; },
    get tool() { return state.tool; },
  },
  act(tool, x, y) { return doAct(tool, x, y); },
  setTool(t) { setTool(t); },
  startLevel(id) { return startLevelById(id); },
  solution(id) {
    const board = levelById(id);
    if (!board) return null;
    const sol = solve(board);
    return sol ? { actions: sol.actions, path: sol.path } : null;
  },
  autopilot(id) {
    const board = levelById(id);
    if (!board) return false;
    startLevelById(id);
    const sol = solve(board);
    if (!sol) return false;
    state.autopilot = true;
    state.autoPath = sol.path;
    state.autoIndex = 0;
    state.autoNextAt = performance.now() + 350;
    return true;
  },
  save: {
    get data() { return JSON.parse(JSON.stringify(save)); },
    get settings() { return JSON.parse(JSON.stringify(save.settings)); },
    get unlocked() { return save.unlocked; },
    get best() { return JSON.parse(JSON.stringify(save.best)); },
  },
  feel() { return feelInfo(); },
  audio() { return audioInfo(); },
  cellScreen(x, y) {
    if (!state.run) return null;
    const w = cellToWorld(state.run.board, x, y);
    const v = new THREE.Vector3(w.x, 0.5, w.z).project(camera);
    return { x: (v.x * 0.5 + 0.5) * window.innerWidth, y: (-v.y * 0.5 + 0.5) * window.innerHeight };
  },
  setShake(v) { settings.shake = Math.round(v * 100); persistSave(); },
  setFlash(v) { settings.flash = v; persistSave(); },
  setMusic(v) { settings.music = v; musicOn = v; if (v) startMusic(); else stopMusic(); persistSave(); },
  setTextSize(v) {
    settings.textSize = v; persistSave();
    document.body.classList.toggle('text-large', v === 'large');
    document.body.classList.toggle('text-xlarge', v === 'xlarge');
  },
  setContrast(v) { settings.contrast = v; persistSave(); document.body.classList.toggle('high-contrast', !!v); },
  layout: layoutInfo,
};

// ------------------------------------------------------------------ animate
let lastT = performance.now();
let fpsTimer = 0;
function animate(now) {
  requestAnimationFrame(animate);
  const rawDt = Math.min(0.1, (now - lastT) / 1000 || 0.016);
  lastT = now;
  // Hit-stop: freeze the world briefly on big moments.
  const dt = now < state.hitStopUntil ? 0 : rawDt;
  if (state.run && state.phase === 'playing' && !state.demo) state.runTime += rawDt;
  // Demo: replay the solver route behind the menu, cycling levels.
  // Scheduled on real time: frame dt is clamped, so a game-time
  // timer would crawl under swiftshader (one act per ~5s at DSF 2).
  if (state.demo && state.run) {
    if (now >= state.demoNextAt) {
      state.demoNextAt = now + 700;
      if (state.demoIndex < state.demoPath.length && state.run.phase === 'playing') {
        const mv = state.demoPath[state.demoIndex++];
        simAct(state.run, mv.tool, mv.x, mv.y);
        state.cartsDelivered = state.run.carts.filter((c) => c.delivered).length;
        if (state.run.lastEvent && state.run.lastEvent.delivered.length) {
          for (const di of state.run.lastEvent.delivered) {
            const c = state.run.board.carts[di];
            spawnBurst(sparkPool, c.x, c.y, 8, 0.7, 1.2, 0.8, 0.5);
          }
        }
        syncLevelView(state.run, 0.016);
      } else {
        const next = (state.demoLevel % LEVELS.length) + 1;
        startDemoLevel(next);
      }
    }
  }
  // Autopilot: solver route via real acts, on real time (see demo).
  if (state.autopilot && state.phase === 'playing' && !state.demo && state.run) {
    if (now >= state.autoNextAt && state.autoIndex < state.autoPath.length) {
      state.autoNextAt = now + 350;
      const mv = state.autoPath[state.autoIndex++];
      doAct(mv.tool, mv.x, mv.y);
      if (state.run.phase !== 'playing') state.autopilot = false;
    }
  }
  // Trauma shake decays; camera follows with a shake offset.
  state.trauma = Math.max(0, state.trauma - dt * 1.6);
  const shake = state.trauma * state.trauma * ((settings.shake ?? 100) / 100);
  const aspect = window.innerWidth / window.innerHeight;
  const menuOffset = state.demo && aspect >= 1 ? -Math.max(state.run.board.cols, state.run.board.rows) * CELL * 0.34 : 0;
  camera.position.set(
    camBase.x + (Math.random() - 0.5) * shake * 0.5,
    camBase.y + (Math.random() - 0.5) * shake * 0.4,
    camBase.z + (Math.random() - 0.5) * shake * 0.5,
  );
  camera.lookAt(camTarget.x + menuOffset, camTarget.y, camTarget.z);
  // The far tunnel glow breathes.
  if (farGlow) {
    farGlow.disc.material.color.setHSL(0.08, 0.9, 0.55 + Math.sin(now / 900) * 0.06);
  }
  // Denial marker fades.
  if (denialMarker && denialMarker.visible) {
    denialMarkerT -= dt;
    denialMarker.scale.setScalar(1 + (0.6 - Math.max(0, denialMarkerT)) * 0.4);
    if (denialMarkerT <= 0) denialMarker.visible = false;
  }
  // Cursor ring + beam follow the cursor.
  if (cursorRing && state.run && !state.demo && state.phase === 'playing') {
    const w = cellToWorld(state.run.board, state.cursor.x, state.cursor.y);
    cursorRing.position.set(w.x, 0.06, w.z);
    cursorRing.visible = true;
    cursorBeam.position.set(w.x, 0.8, w.z);
    cursorBeam.visible = true;
  } else if (cursorRing) {
    cursorRing.visible = false;
    cursorBeam.visible = false;
  }
  if (hoverRing && hoverCell && state.run && !state.demo && state.phase === 'playing') {
    const w = cellToWorld(state.run.board, hoverCell.x, hoverCell.y);
    hoverRing.position.set(w.x, 0.06, w.z);
    hoverRing.visible = true;
  } else if (hoverRing) {
    hoverRing.visible = false;
  }
  if (state.run) syncLevelView(state.run, dt);
  updateParticles(sparkPool, dt);
  updateParticles(dustPool, dt);
  // Toast expiry (backup to the wall-clock timer in showToast).
  if (state.toastUntil && now > state.toastUntil) {
    hideToast();
  }
  // FPS readout.
  fpsSamples.push(1 / Math.max(rawDt, 0.001));
  if (fpsSamples.length > 60) fpsSamples.shift();
  fpsTimer += rawDt;
  if (fpsTimer > 1) {
    fpsTimer = 0;
    const avg = Math.round(fpsSamples.reduce((a, b) => a + b, 0) / fpsSamples.length);
    const perf = $('perf-readout');
    if (perf) perf.textContent = `Performance: ${avg} fps`;
  }
  if (composer) composer.render();
  else if (renderer) renderer.render(scene, camera);
}

// ------------------------------------------------------------------ settings / wiring
function toggleMute() {
  settings.muted = !settings.muted;
  persistSave();
  if (masterGain) masterGain.gain.value = settings.muted ? 0 : (settings.volume ?? 0.8);
  syncMuteButtons();
}
function syncMuteButtons() {
  const label = settings.muted ? 'Sound: Off' : 'Sound: On';
  for (const id of ['btn-mute-hud', 'btn-mute-menu', 'btn-mute-pause']) {
    const el = $(id);
    if (el) el.textContent = label;
  }
}
function applySettingsToDom() {
  document.body.classList.toggle('text-large', settings.textSize === 'large');
  document.body.classList.toggle('text-xlarge', settings.textSize === 'xlarge');
  document.body.classList.toggle('high-contrast', !!settings.contrast);
  document.body.classList.toggle('reduce-flashing', !!settings.reduceFlashing);
  $('volume-range').value = Math.round((settings.volume ?? 0.8) * 100);
  $('volume-value').textContent = `${Math.round((settings.volume ?? 0.8) * 100)}%`;
  $('shake-range').value = settings.shake ?? 100;
  $('shake-value').textContent = `${settings.shake ?? 100}%`;
  $('music-toggle').checked = settings.music !== false;
  $('sfx-toggle').checked = settings.sfx !== false;
  $('reduce-flashing').checked = !!settings.reduceFlashing;
  $('text-size-select').value = settings.textSize || 'normal';
  $('high-contrast-toggle').checked = !!settings.contrast;
  syncMuteButtons();
}
function wireButtons() {
  $('btn-play').addEventListener('click', () => { playSfx('ui'); startLevelById(nextUnclearedId()); });
  $('btn-levels').addEventListener('click', () => { playSfx('ui'); renderLevelCards(); pushScreen('levels'); });
  $('btn-levels-back').addEventListener('click', () => { playSfx('ui'); popScreen(); });
  $('btn-howto').addEventListener('click', () => { playSfx('ui'); pushScreen('howto'); });
  $('btn-howto-close').addEventListener('click', () => { playSfx('ui'); popScreen(); });
  $('btn-settings').addEventListener('click', () => { playSfx('ui'); pushScreen('settings'); });
  $('btn-settings-close').addEventListener('click', () => { playSfx('ui'); popScreen(); });
  $('btn-next').addEventListener('click', () => { playSfx('ui'); startLevelById(Math.min(state.levelId + 1, LEVELS.length)); });
  $('btn-replay').addEventListener('click', () => { playSfx('ui'); startLevelById(state.levelId); });
  $('btn-menu-complete').addEventListener('click', () => { playSfx('ui'); quitToMenu(); });
  $('btn-retry').addEventListener('click', () => { playSfx('ui'); startLevelById(state.levelId); });
  $('btn-menu-gameover').addEventListener('click', () => { playSfx('ui'); quitToMenu(); });
  $('btn-resume').addEventListener('click', () => { playSfx('ui'); resumeGame(); });
  $('btn-restart').addEventListener('click', () => { playSfx('ui'); restartLevel(); });
  $('btn-quit').addEventListener('click', () => { playSfx('ui'); quitToMenu(); });
  $('btn-pause').addEventListener('click', () => { playSfx('ui'); pauseGame(); });
  for (const id of ['btn-mute-hud', 'btn-mute-menu', 'btn-mute-pause']) {
    $(id).addEventListener('click', () => { ensureAudio(); toggleMute(); });
  }
  $('tool-switch').addEventListener('click', () => toolButton('switch'));
  $('tool-brake').addEventListener('click', () => toolButton('brake'));
  $('tool-shunt').addEventListener('click', () => toolButton('shunt'));
  $('tool-wait').addEventListener('click', () => { doAct('wait'); });
  $('chip-momentum').addEventListener('click', () => {
    showToast('Momentum — carts gain speed on downhill grades; a fast cart derails on the points, a bend, or past her smelter. Brake her the turn after she rolls onto a grade — every pull wears the brakes, and only the depot services them.', 3600);
    playSfx('ui');
  });
  $('chip-orders').addEventListener('click', () => {
    showToast('Orders — every cart sails on a deadline and owes one smelter; the wrong smelter or a late delivery loses her. The board counts the turns each cart has left — the tight deadline goes first.', 3600);
    playSfx('ui');
  });
  $('volume-range').addEventListener('input', (e) => {
    settings.volume = Number(e.target.value) / 100;
    $('volume-value').textContent = `${e.target.value}%`;
    if (masterGain) masterGain.gain.value = settings.muted ? 0 : settings.volume;
    persistSave();
  });
  $('shake-range').addEventListener('input', (e) => {
    settings.shake = Number(e.target.value);
    $('shake-value').textContent = `${e.target.value}%`;
    persistSave();
  });
  $('music-toggle').addEventListener('change', (e) => {
    settings.music = e.target.checked;
    musicOn = e.target.checked;
    if (musicOn) startMusic(); else stopMusic();
    persistSave();
  });
  $('sfx-toggle').addEventListener('change', (e) => { settings.sfx = e.target.checked; persistSave(); });
  $('reduce-flashing').addEventListener('change', (e) => {
    settings.reduceFlashing = e.target.checked;
    document.body.classList.toggle('reduce-flashing', e.target.checked);
    persistSave();
  });
  $('text-size-select').addEventListener('change', (e) => {
    settings.textSize = e.target.value;
    document.body.classList.toggle('text-large', e.target.value === 'large');
    document.body.classList.toggle('text-xlarge', e.target.value === 'xlarge');
    persistSave();
  });
  $('high-contrast-toggle').addEventListener('change', (e) => {
    settings.contrast = e.target.checked;
    document.body.classList.toggle('high-contrast', e.target.checked);
    persistSave();
  });
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('keydown', onKey);
}

// ------------------------------------------------------------------ boot
function boot() {
  try {
    initThree();
  } catch (err) {
    console.error('WebGL init failed', err);
    $('webgl-error').classList.remove('hidden');
  }
  wireButtons();
  applySettingsToDom();
  renderLevelCards();
  updateMenuLines();
  if (urlLevel >= 1 && urlLevel <= LEVELS.length) {
    // Deep link: jump straight into a level (unlocked check still
    // applies unless ?unlock=1).
    if (isLevelUnlocked(save, urlLevel) || urlUnlock) {
      startLevelById(urlLevel);
    } else {
      startDemo();
    }
  } else {
    startDemo();
  }
  requestAnimationFrame(animate);
}
boot();
