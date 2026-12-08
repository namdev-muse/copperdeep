// Copperdeep v0.4.0 — pure simulation core (no DOM, no Three.js).
//
// A 3D minecart-switching puzzle. The ONE verb: ROUTE THE ORE.
// Each turn the player performs ONE action — FLIP a track switch,
// BRAKE a cart, SHUNT a cart to a siding (hold it one tick), or
// WAIT — then the sim advances one tick: every cart advances along
// its track (one cell at speed 1, two cells at speed 2). Guide every
// cart to its CORRECT smelter (copper to the copper smelter, iron to
// iron, tin to tin) before its deadline, inside the turn budget.
//
// Every input is a discrete tap (click a cell / keyboard cursor +
// confirm), never a hold, so tap-only playtest tooling can genuinely
// play it (Tide/Cycle lessons). Cart positions, switch states, brake
// wear and the order board show where things ARE (state), never where
// to act: no suggested switch, no preview of uncommitted moves,
// no next-step oracle (Orbit lesson).
//
// Coordinates: grid cells (x east, y south, matching map rows).
//
// Deterministic: levels are hand-built from fixed definitions; the
// track/cart/brake rules and the IDA* solver give identical results
// for identical inputs. No Math.random anywhere in the sim.
//
// Track model (deterministic, cell-stepped):
//  - '-' E-W straight, '|' N-S straight, 'D' E-W depot track,
//    'd' N-S depot track (a cart passing over a depot has its brakes
//    serviced — wear reset to max).
//  - '/' curve: N->E, E->N, S->W, W->S. '\' curve: N->W, W->N,
//    S->E, E->S. (Same diagonal convention as Harborlight's mirrors.)
//  - 's' switch: a points mechanism with one entry direction and two
//    exits (A/B states, toggled by FLIP). A cart entering from any
//    other direction runs off the points (derailed).
//  - 'A' copper smelter, 'B' iron smelter, 'C' tin smelter (terminal:
//    a cart entering its matching smelter is delivered; any other
//    smelter loses it, 'wrong').
//  - '#' rock, '.' open ground (no track — a cart stepping there
//    derails).
//
// Momentum & brake wear (seeded at M1, LIVE since M4 — Millwright pattern):
//  - Speed is 1 or 2. A cart stepping on a downhill grade cell gains
//    +1 speed (max 2) at the end of the tick; a LIGHT cart stepping on
//    an uphill grade drops to speed 1 (a heavy cart's momentum carries
//    it over the rise). Grades apply at end of tick, so a brake must
//    be thrown the turn AFTER the grade, before the hazard.
//  - A cart at speed 2 that enters a switch runs off the points
//    ('derailed'), that enters a curve derails, and that enters its
//    smelter overshoots it ('overshoot'). Brake first.
//  - BRAKE costs wear: light 1, heavy 2. A brake is denied when the
//    cart is already crawling ('slow') or its brakes are worn below
//    the cost ('worn'). The depot services brakes (wear reset).
//  - SHUNT holds one cart on its siding for the tick (it does not
//    move); every other cart advances. Timing a shunt is how two
//    carts share one switch without colliding.
//  - Collision: two carts ending a step on the same cell, or swapping
//    cells in one step, crash ('crash') — both are lost.
//  - A loss beats a win on the same tick (the mine is ruined even on
//    a delivery tick); a delivery on its deadline turn still wins.
//
// Smelter order schedule (seeded at M1, LIVE since M4):
//  - Every cart posts a deadline in turns: a cart still at sea when
//    its deadline turn ends is lost ('late'). Levels 1 runs deadlines
//    one past the budget (no bite); Levels 2–3 stagger them so the
//    delivery order is itself a decision.

export const VERSION = '0.4.0';
export const SAVE_KEY = 'copperdeep-save-v1';

export const TOOLS = ['switch', 'brake', 'shunt', 'wait'];
export const SCORE = { clear: 1000, cart: 300, spareTurn: 50 };
export const ORE_SMELTER = { copper: 'A', iron: 'B', tin: 'C' };
export const SMELTER_ORE = { A: 'copper', B: 'iron', C: 'tin' };

export function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- levels
// Levels are authored as ASCII maps so the mine reads at a glance:
//   '#' rock (no track)         '.' open ground (no track)
//   '-' E-W track               '|' N-S track
//   '/' curve (N-W / S-E)       '\' curve (N-E / S-W)
//   's' switch                  'D' E-W depot track  'd' N-S depot track
//   'A' copper smelter          'B' iron smelter     'C' tin smelter
// Switches live in def.switches (they are not map chars beyond 's'):
//   { x, y, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' }
// entry is the direction of travel INTO the switch cell; exits are
// directions of travel OUT, keyed by state A/B.
// Grades live in def.downhill / def.uphill as ['x,y', ...] lists.
// Carts live in def.carts:
//   { x, y, dir, ore, load, speed, wear, wearMax, deadline, name }
// parActions is certified by the IDA* solver below (tests/bot.js
// replays it through the public act() hook); budgets sit at
// par + 5 tuned so a random-act bot wins 0/200 on every level
// (the anti-slop gate outranks convenience — Harborlight M1 lesson:
// the first one-switch L1 let random win, so the shipped L1 is a
// two-switch route with three brake windows).

const TERRAIN = {
  '#': 'rock', '.': 'ground',
  '-': 'track', '|': 'track', '/': 'curve', '\\': 'curve',
  s: 'switch', D: 'depot', d: 'depot',
  A: 'smelter', B: 'smelter', C: 'smelter',
};

const DIRS = {
  N: { dx: 0, dy: -1 }, E: { dx: 1, dy: 0 },
  S: { dx: 0, dy: 1 }, W: { dx: -1, dy: 0 },
};
export const DIR_LIST = ['N', 'E', 'S', 'W'];
export function opposite(dir) {
  return { N: 'S', S: 'N', E: 'W', W: 'E' }[dir];
}

// Curve exit, keyed by direction of travel (a rail follows its
// diagonal exactly as a mirror reflects it): '/' turns N->E, E->N,
// S->W, W->S; '\' turns N->W, W->N, S->E, E->S.
export function curveExit(dir, orient) {
  if (orient === '/') return { N: 'E', E: 'N', S: 'W', W: 'S' }[dir];
  return { N: 'W', W: 'N', S: 'E', E: 'S' }[dir];
}

export function parseLevel(def) {
  const rows = def.map.length;
  const cols = def.map[0].length;
  const terrain = [];
  const smelterOre = {};
  let switches = [];
  for (let y = 0; y < rows; y++) {
    if (def.map[y].length !== cols) throw new Error(`level ${def.id}: ragged map row ${y}`);
    for (let x = 0; x < cols; x++) {
      const ch = def.map[y][x];
      if (!TERRAIN[ch]) throw new Error(`level ${def.id}: unknown map char '${ch}'`);
      terrain.push(ch);
      if (ch === 'A' || ch === 'B' || ch === 'C') smelterOre[y * cols + x] = SMELTER_ORE[ch];
    }
  }
  switches = (def.switches || []).map((s) => {
    if (terrain[s.y * cols + s.x] !== 's') {
      throw new Error(`level ${def.id}: switch at (${s.x},${s.y}) is not on an 's' cell`);
    }
    if (!DIR_LIST.includes(s.entry)) throw new Error(`level ${def.id}: bad switch entry '${s.entry}'`);
    if (!s.exits || !DIR_LIST.includes(s.exits.A) || !DIR_LIST.includes(s.exits.B)) {
      throw new Error(`level ${def.id}: switch at (${s.x},${s.y}) needs exits {A,B}`);
    }
    if (s.exits.A === s.exits.B) throw new Error(`level ${def.id}: switch at (${s.x},${s.y}) has identical exits`);
    if (s.state !== 'A' && s.state !== 'B') throw new Error(`level ${def.id}: switch at (${s.x},${s.y}) needs state A/B`);
    return { ...s, exits: { ...s.exits } };
  });
  const downhill = new Set((def.downhill || []).map((c) => {
    const [x, y] = c.split(',').map(Number);
    if (!['-', '|', '/', '\\', 's', 'D', 'd'].includes(terrain[y * cols + x])) {
      throw new Error(`level ${def.id}: downhill at (${x},${y}) is not on track`);
    }
    return y * cols + x;
  }));
  const uphill = new Set((def.uphill || []).map((c) => {
    const [x, y] = c.split(',').map(Number);
    if (!['-', '|', '/', '\\', 's', 'D', 'd'].includes(terrain[y * cols + x])) {
      throw new Error(`level ${def.id}: uphill at (${x},${y}) is not on track`);
    }
    return y * cols + x;
  }));
  const carts = (def.carts || []).map((c) => {
    const t = terrain[c.y * cols + c.x];
    if (!['-', '|', '/', '\\', 's', 'D', 'd'].includes(t)) {
      throw new Error(`level ${def.id}: cart ${c.name} at (${c.x},${c.y}) is not on track`);
    }
    if (!DIR_LIST.includes(c.dir)) throw new Error(`level ${def.id}: cart ${c.name} has bad dir '${c.dir}'`);
    if (!ORE_SMELTER[c.ore]) throw new Error(`level ${def.id}: cart ${c.name} has bad ore '${c.ore}'`);
    if (c.load !== 'light' && c.load !== 'heavy') throw new Error(`level ${def.id}: cart ${c.name} has bad load '${c.load}'`);
    if (typeof c.wearMax !== 'number' || c.wearMax < 0) throw new Error(`level ${def.id}: cart ${c.name} needs wearMax`);
    if (typeof c.deadline !== 'number' || c.deadline < 1) throw new Error(`level ${def.id}: cart ${c.name} needs a deadline`);
    return { ...c, speed: c.speed || 1, wear: c.wear ?? c.wearMax };
  });
  if (carts.length === 0) throw new Error(`level ${def.id}: no carts`);
  for (const c of carts) {
    if (!Object.values(smelterOre).includes(c.ore)) {
      throw new Error(`level ${def.id}: no ${c.ore} smelter on the map for cart ${c.name}`);
    }
  }
  return {
    ...def,
    cols,
    rows,
    terrain,
    smelterOre,
    switches,
    downhill,
    uphill,
    carts,
  };
}

export const LEVELS = [
  parseLevel({
    id: 1,
    name: 'First Seam',
    hint: 'One cart, one smelter, two switches standing wrong. Throw the points at E4 and E2 so she turns north — and brake her on every grade (C4, E3, E2, F2): a cart rolling fast into the points or the smelter runs off the rails. Her brakes hold exactly four pulls, so waste none.',
    map: [
      '###########',
      '#...s-A...#',
      '#...|.....#',
      '#---s----B#',
      '#.........#',
      '#.........#',
      '###########',
    ],
    switches: [
      { x: 4, y: 3, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
      { x: 4, y: 1, entry: 'N', exits: { A: 'E', B: 'N' }, state: 'B' },
    ],
    downhill: ['2,3', '4,2', '4,1', '5,1'],
    carts: [
      { x: 1, y: 3, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 4, wearMax: 4, deadline: 11, name: 'Copper' },
    ],
    budget: 10, parActions: 7,
    parPath: [
      { tool: 'wait' }, { tool: 'brake', x: 2, y: 3 },
      { tool: 'switch', x: 4, y: 3 }, { tool: 'switch', x: 4, y: 1 },
      { tool: 'brake', x: 4, y: 2 }, { tool: 'brake', x: 4, y: 1 },
      { tool: 'brake', x: 5, y: 1 },
    ],
  }),
  parseLevel({
    id: 2,
    name: 'The Long Drop',
    hint: 'A heavy load on a long drop. Brake her on every grade — the brakes wear two a pull, and the depot at I4 is the only place to service them. The grade runs under the depot itself, so brake her there too. Throw the points at H4 and J4 east, to the iron smelter, not north to the copper.',
    map: [
      '############',
      '#......A...#',
      '#......|...#',
      '#......sDsB#',
      '#......|...#',
      '#------/...#',
      '#..........#',
      '############',
    ],
    switches: [
      { x: 7, y: 3, entry: 'N', exits: { A: 'E', B: 'N' }, state: 'B' },
      { x: 9, y: 3, entry: 'E', exits: { A: 'E', B: 'N' }, state: 'B' },
    ],
    downhill: ['3,5', '7,4', '8,3', '9,3'],
    carts: [
      { x: 1, y: 5, dir: 'E', ore: 'iron', load: 'heavy', speed: 1, wear: 4, wearMax: 4, deadline: 12, name: 'Iron' },
    ],
    budget: 13, parActions: 10,
    parPath: [
      { tool: 'wait' }, { tool: 'wait' }, { tool: 'wait' },
      { tool: 'brake', x: 5, y: 5 }, { tool: 'wait' },
      { tool: 'switch', x: 9, y: 3 }, { tool: 'brake', x: 7, y: 4 },
      { tool: 'switch', x: 7, y: 3 }, { tool: 'brake', x: 8, y: 3 },
      { tool: 'brake', x: 9, y: 3 },
    ],
  }),
  parseLevel({
    id: 3,
    name: 'Three Carts',
    hint: 'Three carts, one switch, three deadlines. The iron cart is heavy — brake her on both grades, and let the depot service her brakes between them. Throw F5 north for the tin and copper, then throw F4 north for the copper alone.',
    map: [
      '##############',
      '#...A\\..C...B#',
      '#....|..|...|#',
      '#....s--s...|#',
      '#----s--D---/#',
      '#............#',
      '#............#',
      '##############',
    ],
    switches: [
      { x: 5, y: 4, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
      { x: 5, y: 3, entry: 'N', exits: { A: 'E', B: 'N' }, state: 'A' },
      { x: 8, y: 3, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'A' },
    ],
    downhill: ['5,2', '7,4', '9,4'],
    carts: [
      { x: 1, y: 4, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 10, name: 'Copper' },
      { x: 2, y: 4, dir: 'E', ore: 'tin', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 12, name: 'Tin' },
      { x: 3, y: 4, dir: 'E', ore: 'iron', load: 'heavy', speed: 1, wear: 3, wearMax: 3, deadline: 13, name: 'Iron' },
    ],
    budget: 13, parActions: 10,
    parPath: [
      { tool: 'wait' }, { tool: 'wait' }, { tool: 'wait' },
      { tool: 'switch', x: 5, y: 4 }, { tool: 'shunt', x: 5, y: 4 },
      { tool: 'switch', x: 5, y: 3 }, { tool: 'brake', x: 11, y: 4 },
      { tool: 'brake', x: 5, y: 2 },
      { tool: 'wait' }, { tool: 'wait' },
    ],
  }),
  parseLevel({
    id: 4,
    name: 'The Convoy',
    hint: 'An iron cart leads, a copper cart follows — and the follower gains on the grades. Brake the copper cart before she rear-ends the iron, throw the points at J6 north for her once the iron is through, and brake the iron before the smelter.',
    map: [
      '##############',
      '#........A...#',
      '#........|...#',
      '#........|...#',
      '#........|...#',
      '#--------s--B#',
      '##############',
    ],
    switches: [
      { x: 9, y: 5, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
    ],
    downhill: ['5,5', '7,5', '11,5', '9,3'],
    carts: [
      { x: 3, y: 5, dir: 'E', ore: 'iron', load: 'heavy', speed: 1, wear: 4, wearMax: 4, deadline: 13, name: 'Iron' },
      { x: 1, y: 5, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 4, wearMax: 4, deadline: 15, name: 'Copper' },
    ],
    budget: 14, parActions: 11,
    parPath: [
      { tool: 'switch', x: 9, y: 5 }, { tool: 'switch', x: 9, y: 5 }, { tool: 'switch', x: 9, y: 5 }, { tool: 'shunt', x: 7, y: 5 }, { tool: 'brake', x: 7, y: 5 }, { tool: 'brake', x: 7, y: 5 }, { tool: 'switch', x: 9, y: 5 }, { tool: 'switch', x: 9, y: 5 }, { tool: 'brake', x: 11, y: 5 }, { tool: 'brake', x: 9, y: 3 }, { tool: 'switch', x: 9, y: 5 }
    ],
  }),
  parseLevel({
    id: 5,
    name: 'Twin Seams',
    hint: 'Two carts, two smelters, one pair of hands. Copper takes the short lane north at G5; tin runs the long lane to M6 and climbs to the tin smelter. Mind the brake windows: both carts sometimes need the same turn.',
    map: [
      '##############',
      '#.....A.....C#',
      '#.....|.....|#',
      '#.....|.....|#',
      '#-----s.....|#',
      '#-----------s#',
      '#...........|#',
      '##############',
    ],
    switches: [
      { x: 6, y: 4, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
      { x: 12, y: 5, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
    ],
    downhill: ['3,4', '6,2', '4,5', '9,5', '12,2'],
    carts: [
      { x: 1, y: 4, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 4, wearMax: 4, deadline: 13, name: 'Copper' },
      { x: 1, y: 5, dir: 'E', ore: 'tin', load: 'light', speed: 1, wear: 4, wearMax: 4, deadline: 16, name: 'Tin' },
    ],
    budget: 15, parActions: 12,
    parPath: [
      { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'brake', x: 5, y: 4 }, { tool: 'switch', x: 12, y: 5 }, { tool: 'shunt', x: 6, y: 3 }, { tool: 'brake', x: 10, y: 5 }, { tool: 'brake', x: 6, y: 2 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'brake', x: 12, y: 2 }
    ],
  }),
  parseLevel({
    id: 6,
    name: 'Three Smelters',
    hint: 'Three carts, three smelters, two points to dance. Copper goes north at G6, tin north at L6, iron runs east to the end — and the depot at I6 services the iron between her grades.',
    map: [
      '##############',
      '#.....A....C.#',
      '#.....|....|.#',
      '#.....|....|.#',
      '#.....|....|.#',
      '#-----s-D--sB#',
      '##############',
    ],
    switches: [
      { x: 6, y: 5, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
      { x: 11, y: 5, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
    ],
    downhill: ['4,5', '6,3', '11,3', '10,5'],
    carts: [
      { x: 1, y: 5, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 13, name: 'Copper' },
      { x: 2, y: 5, dir: 'E', ore: 'tin', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 16, name: 'Tin' },
      { x: 3, y: 5, dir: 'E', ore: 'iron', load: 'heavy', speed: 1, wear: 4, wearMax: 4, deadline: 17, name: 'Iron' },
    ],
    budget: 16, parActions: 13,
    parPath: [
      { tool: 'shunt', x: 1, y: 5 }, { tool: 'brake', x: 4, y: 5 }, { tool: 'brake', x: 4, y: 5 }, { tool: 'shunt', x: 3, y: 5 }, { tool: 'shunt', x: 3, y: 5 }, { tool: 'switch', x: 6, y: 5 }, { tool: 'brake', x: 4, y: 5 }, { tool: 'brake', x: 10, y: 5 }, { tool: 'brake', x: 10, y: 5 }, { tool: 'switch', x: 11, y: 5 }, { tool: 'brake', x: 6, y: 3 }, { tool: 'brake', x: 11, y: 3 }, { tool: 'switch', x: 6, y: 5 }
    ],
  }),
  parseLevel({
    id: 7,
    name: 'The Full Shift',
    hint: 'Everything the mine has taught, on one shift. Copper climbs the shaft at F6, turns east at F3, and drops to the copper smelter at K5; tin takes the long lane north at L6; iron runs east past the depot. Three deadlines, three brake gauges — spend each turn like it matters.',
    map: [
      '##############',
      '#..........C.#',
      '#....s----\\|.#',
      '#....|....||.#',
      '#....|....A|.#',
      '#----s-D---sB#',
      '##############',
    ],
    switches: [
      { x: 5, y: 5, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
      { x: 5, y: 2, entry: 'N', exits: { A: 'E', B: 'N' }, state: 'B' },
      { x: 11, y: 5, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
    ],
    downhill: ['3,5', '5,3', '10,3', '11,3', '10,5'],
    carts: [
      { x: 1, y: 5, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 16, name: 'Copper' },
      { x: 2, y: 5, dir: 'E', ore: 'tin', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 17, name: 'Tin' },
      { x: 3, y: 5, dir: 'E', ore: 'iron', load: 'heavy', speed: 1, wear: 5, wearMax: 5, deadline: 18, name: 'Iron' },
    ],
    budget: 17, parActions: 14,
    parPath: [
      { tool: 'switch', x: 5, y: 2 }, { tool: 'brake', x: 3, y: 5 }, { tool: 'brake', x: 3, y: 5 }, { tool: 'switch', x: 5, y: 2 }, { tool: 'switch', x: 5, y: 5 }, { tool: 'switch', x: 5, y: 2 }, { tool: 'brake', x: 5, y: 3 }, { tool: 'brake', x: 10, y: 5 }, { tool: 'brake', x: 10, y: 5 }, { tool: 'switch', x: 11, y: 5 }, { tool: 'switch', x: 5, y: 5 }, { tool: 'brake', x: 11, y: 3 }, { tool: 'switch', x: 5, y: 5 }, { tool: 'brake', x: 10, y: 3 }
    ],
  }),
  parseLevel({
    id: 8,
    name: 'The Junction',
    hint: 'Three lanes, three deadlines, one pair of hands. Copper north at G5, tin north at M6, iron all the way east — and the depots are there for the day the brakes run thin. Watch the order board: the tight deadline goes first.',
    map: [
      '##############',
      '#.....A.....C#',
      '#.....|.....|#',
      '#.....|.....|#',
      '#-----s.....|#',
      '#------D----s#',
      '#-------D---B#',
      '##############',
    ],
    switches: [
      { x: 6, y: 4, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
      { x: 12, y: 5, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
    ],
    downhill: ['3,4', '6,2', '12,2', '5,6', '10,6'],
    carts: [
      { x: 1, y: 4, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 4, wearMax: 4, deadline: 10, name: 'Copper' },
      { x: 1, y: 5, dir: 'E', ore: 'tin', load: 'light', speed: 1, wear: 4, wearMax: 4, deadline: 18, name: 'Tin' },
      { x: 1, y: 6, dir: 'E', ore: 'iron', load: 'heavy', speed: 1, wear: 6, wearMax: 6, deadline: 19, name: 'Iron' },
    ],
    budget: 18, parActions: 15,
    parPath: [
      { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'brake', x: 5, y: 4 }, { tool: 'switch', x: 12, y: 5 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'brake', x: 6, y: 2 }, { tool: 'brake', x: 11, y: 6 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'brake', x: 12, y: 2 }
    ],
  }),
  parseLevel({
    id: 9,
    name: 'Iron Haul',
    hint: 'A heavy iron load and two points standing wrong. Throw the points at H7 east and at M5 north before she gets there — and brake her on every grade. The depot at L7 services her brakes for the last climb.',
    map: [
      '##############',
      '#......A....B#',
      '#......|....|#',
      '#......|....|#',
      '#......|....s#',
      '#......|....|#',
      '#------s---D/#',
      '##############',
    ],
    switches: [
      { x: 7, y: 6, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'A' },
      { x: 12, y: 4, entry: 'N', exits: { A: 'W', B: 'N' }, state: 'A' },
    ],
    downhill: ['5,6', '12,5', '12,3'],
    carts: [
      { x: 1, y: 6, dir: 'E', ore: 'iron', load: 'heavy', speed: 1, wear: 6, wearMax: 6, deadline: 17, name: 'Iron' },
    ],
    budget: 19, parActions: 16,
    parPath: [
      { tool: 'switch', x: 7, y: 6 }, { tool: 'switch', x: 7, y: 6 }, { tool: 'switch', x: 7, y: 6 }, { tool: 'switch', x: 7, y: 6 }, { tool: 'brake', x: 5, y: 6 }, { tool: 'switch', x: 7, y: 6 }, { tool: 'switch', x: 12, y: 4 }, { tool: 'switch', x: 7, y: 6 }, { tool: 'switch', x: 7, y: 6 }, { tool: 'switch', x: 7, y: 6 }, { tool: 'switch', x: 7, y: 6 }, { tool: 'switch', x: 7, y: 6 }, { tool: 'brake', x: 12, y: 5 }, { tool: 'switch', x: 7, y: 6 }, { tool: 'brake', x: 12, y: 3 }, { tool: 'switch', x: 7, y: 6 }
    ],
  }),
  parseLevel({
    id: 10,
    name: 'Deep Cut',
    hint: 'Two lanes, two smelters, one long way round for the tin. Copper takes the short lane north at G5; tin runs east, climbs the far shaft, and comes back west along the high lane to H2. Copper owes the smelter by turn 7 — her deadline is the tight one, so she goes first.',
    map: [
      '##############',
      '#.....AC.....#',
      '#.....|s----\\#',
      '#.....|.....|#',
      '#-----s.....|#',
      '#-------D---/#',
      '##############',
    ],
    switches: [
      { x: 6, y: 4, entry: 'E', exits: { A: 'N', B: 'E' }, state: 'B' },
      { x: 7, y: 2, entry: 'W', exits: { A: 'N', B: 'W' }, state: 'B' },
    ],
    downhill: ['3,4', '6,2', '4,5', '12,3', '9,2'],
    carts: [
      { x: 1, y: 4, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 4, wearMax: 4, deadline: 7, name: 'Copper' },
      { x: 1, y: 5, dir: 'E', ore: 'tin', load: 'light', speed: 1, wear: 4, wearMax: 4, deadline: 21, name: 'Tin' },
    ],
    budget: 21, parActions: 18,
    parPath: [
      { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'brake', x: 5, y: 4 }, { tool: 'switch', x: 7, y: 2 }, { tool: 'brake', x: 8, y: 5 }, { tool: 'brake', x: 6, y: 2 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'brake', x: 12, y: 3 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'brake', x: 9, y: 2 }, { tool: 'switch', x: 6, y: 4 }, { tool: 'switch', x: 6, y: 4 }
    ],
  }),
  parseLevel({
    id: 11,
    name: 'The Long Switchback',
    hint: 'A heavy load on the longest haul in the mine. Four grades, one depot — and the depot is not a luxury: without it her brakes give out before the last grade. Throw the points at F4 north at the end of the high lane.',
    map: [
      '##############',
      '#....B.......#',
      '#....|.......#',
      '#----s------\\#',
      '#....|......|#',
      '#....|......|#',
      '#----------D/#',
      '##############',
    ],
    switches: [
      { x: 5, y: 3, entry: 'W', exits: { A: 'N', B: 'W' }, state: 'B' },
    ],
    downhill: ['3,6', '9,6', '12,4', '8,3'],
    carts: [
      { x: 1, y: 6, dir: 'E', ore: 'iron', load: 'heavy', speed: 1, wear: 5, wearMax: 5, deadline: 19, name: 'Iron' },
    ],
    budget: 22, parActions: 19,
    parPath: [
      { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'brake', x: 9, y: 6 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'brake', x: 12, y: 4 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'brake', x: 6, y: 3 }, { tool: 'switch', x: 5, y: 3 }, { tool: 'switch', x: 5, y: 3 }
    ],
  }),
  parseLevel({
    id: 12,
    name: 'The Switchback',
    hint: 'One cart, one long way round. She runs east, climbs north, and comes back west along the high lane — brake her on every grade, and throw the points at F5 north before she reaches them.',
    map: [
      '##############',
      '#....A.......#',
      '#....|.......#',
      '#....|.......#',
      '#----s-----\\.#',
      '#....|.....|.#',
      '#----------/.#',
      '##############',
    ],
    switches: [
      { x: 5, y: 4, entry: 'W', exits: { A: 'N', B: 'W' }, state: 'B' },
    ],
    downhill: ['11,5', '7,4', '9,6'],
    carts: [
      { x: 1, y: 6, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 4, wearMax: 4, deadline: 22, name: 'Copper' },
    ],
    budget: 24, parActions: 21,
    parPath: [
      { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'brake', x: 9, y: 6 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'brake', x: 11, y: 5 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'brake', x: 7, y: 4 }, { tool: 'switch', x: 5, y: 4 }, { tool: 'wait' }, { tool: 'switch', x: 5, y: 4 }, { tool: 'switch', x: 5, y: 4 }
    ],
  }),
];

export function levelById(id) {
  return LEVELS.find((l) => l.id === id) || null;
}

// ---------------------------------------------------------------- grid helpers
export function inBounds(board, x, y) {
  return x >= 0 && y >= 0 && x < board.cols && y < board.rows;
}
export function idx(board, x, y) { return y * board.cols + x; }
export function cellXY(board, i) { return { x: i % board.cols, y: Math.floor(i / board.cols) }; }

export function switchAt(switches, x, y) {
  return switches.find((s) => s.x === x && s.y === y) || null;
}

// Exit direction of travel out of cell (x,y) for a cart that entered
// it travelling in entryDir. Returns null when the track does not
// continue that way (rock, open ground, a straight entered from the
// side, a switch entered off its entry). Smelter cells are terminal:
// they return null here — entry onto a smelter is resolved by the
// movement loop (delivered / wrong / overshoot), never by an exit.
export function trackExit(board, switches, x, y, entryDir) {
  if (!inBounds(board, x, y)) return null;
  const t = board.terrain[idx(board, x, y)];
  if (t === '-') return entryDir === 'E' ? 'E' : entryDir === 'W' ? 'W' : null;
  if (t === 'D') return entryDir === 'E' ? 'E' : entryDir === 'W' ? 'W' : null;
  if (t === '|') return entryDir === 'N' ? 'N' : entryDir === 'S' ? 'S' : null;
  if (t === 'd') return entryDir === 'N' ? 'N' : entryDir === 'S' ? 'S' : null;
  if (t === '/') return curveExit(entryDir, '/');
  if (t === '\\') return curveExit(entryDir, '\\');
  if (t === 's') {
    const sw = switchAt(switches, x, y);
    if (!sw) return null;
    if (entryDir !== sw.entry) return null;
    return sw.exits[sw.state];
  }
  return null;
}

// Shortest track distance (in cells) from a cart's cell, travelling
// in fromDir, to a smelter cell, ignoring switch states (both exits
// allowed) — so it never overestimates: the solver's admissible
// lower bound. Returns Infinity when the smelter cannot be reached.
export function trackDistance(board, fromX, fromY, fromDir, toX, toY) {
  const startKey = `${fromX},${fromY},${fromDir}`;
  const seen = new Set([startKey]);
  const queue = [{ x: fromX, y: fromY, dir: fromDir, d: 0 }];
  while (queue.length) {
    const cur = queue.shift();
    if (cur.x === toX && cur.y === toY) return cur.d;
    const exit = trackExit(board, board.switches, cur.x, cur.y, cur.dir);
    if (!exit) continue;
    // Both switch states are allowed in the bound: also try the
    // other exit of a switch cell.
    const exits = [exit];
    const t = board.terrain[idx(board, cur.x, cur.y)];
    if (t === 's') {
      const sw = switchAt(board.switches, cur.x, cur.y);
      if (sw && cur.dir === sw.entry) {
        const other = sw.exits[sw.state === 'A' ? 'B' : 'A'];
        if (other !== exit) exits.push(other);
      }
    }
    for (const e of exits) {
      const nx = cur.x + DIRS[e].dx;
      const ny = cur.y + DIRS[e].dy;
      if (!inBounds(board, nx, ny)) continue;
      const nt = board.terrain[idx(board, nx, ny)];
      if (nt === '#' || nt === '.') continue;
      const key = `${nx},${ny},${e}`;
      if (seen.has(key)) continue;
      seen.add(key);
      queue.push({ x: nx, y: ny, dir: e, d: cur.d + 1 });
    }
  }
  return Infinity;
}

export function smelterCellFor(board, ore) {
  for (let i = 0; i < board.terrain.length; i++) {
    if (board.smelterOre[i] === ore) return cellXY(board, i);
  }
  return null;
}

// ---------------------------------------------------------------- runs
export function brakeCost(cart) {
  return cart.load === 'heavy' ? 2 : 1;
}

export function createRun(board) {
  const run = {
    board,
    switches: board.switches.map((s) => ({ ...s, exits: { ...s.exits } })),
    carts: board.carts.map((c) => ({
      ...c, delivered: false, lost: false, held: false,
      gradeDown: false, gradeUp: false,
    })),
    turn: 0,
    phase: 'playing', // 'playing' | 'won' | 'lost'
    failReason: null, // 'derailed' | 'overshoot' | 'wrong' | 'crash' | 'late' | 'budget'
    deniedReason: null,
    lastEvent: null,
    score: 0,
    scoreParts: null,
  };
  return run;
}

export function startRun(levelId) {
  const board = levelById(levelId);
  if (!board) return null;
  return createRun(board);
}

export function cartsRemaining(run) {
  return run.carts.filter((c) => !c.delivered).length;
}

export function finishScore(run) {
  const delivered = run.carts.filter((c) => c.delivered).length;
  if (run.phase === 'won') {
    const spare = Math.max(0, run.board.budget - run.turn) * SCORE.spareTurn;
    run.scoreParts = {
      clear: SCORE.clear,
      carts: delivered * SCORE.cart,
      spare,
    };
    run.score = SCORE.clear + delivered * SCORE.cart + spare;
  } else {
    run.scoreParts = { carts: delivered * SCORE.cart };
    run.score = delivered * SCORE.cart;
  }
  return run.score;
}

// Clear ranks by turns vs solver par: S ≤ par+1, A ≤ par+4, B otherwise.
export function rankFor(run) {
  if (run.phase !== 'won') return null;
  if (run.turn <= run.board.parActions + 1) return 'S';
  if (run.turn <= run.board.parActions + 4) return 'A';
  return 'B';
}

// ---------------------------------------------------------------- tick
// One deterministic tick after the player's action. Carts move on a
// worklist, not in a fixed order: any cart whose next cell is free
// takes one step, and a cart whose next cell is still occupied waits
// for the cart ahead to move away — so a follower stepping into the
// leader's vacated cell is a follow, never a crash, and no sort has
// to guess which cart is "in front" across a switch (a cart sitting
// ON a switch still travels on its entry direction, so a fixed
// front-to-back sort misorders it — the L3 crash). Each cart moves
// `speed` steps; per step the exit is read from the track under its
// current cell, then the next cell is entered. Grade changes apply
// at the end of the tick. Returns the tick report.
function tick(run) {
  const board = run.board;
  const delivered = [];
  const lost = [];
  const startPos = run.carts.map((c) => ({ x: c.x, y: c.y }));
  const remaining = run.carts.map((c) => (c.delivered || c.lost || c.held) ? 0 : c.speed);
  for (const c of run.carts) if (c.held) c.held = false;
  let progressed = true;
  while (progressed) {
    progressed = false;
    for (let ci = 0; ci < run.carts.length; ci++) {
      const cart = run.carts[ci];
      if (cart.delivered || cart.lost || remaining[ci] <= 0) continue;
      const exit = trackExit(board, run.switches, cart.x, cart.y, cart.dir);
      if (!exit) {
        cart.lost = true;
        lost.push({ cart: ci, reason: 'derailed' });
        remaining[ci] = 0;
        progressed = true;
        continue;
      }
      const nx = cart.x + DIRS[exit].dx;
      const ny = cart.y + DIRS[exit].dy;
      if (!inBounds(board, nx, ny)) {
        cart.lost = true;
        lost.push({ cart: ci, reason: 'derailed' });
        remaining[ci] = 0;
        progressed = true;
        continue;
      }
      const t = board.terrain[idx(board, nx, ny)];
      if (t === '#' || t === '.') {
        cart.lost = true;
        lost.push({ cart: ci, reason: 'derailed' });
        remaining[ci] = 0;
        progressed = true;
        continue;
      }
      // A switch entered off its entry runs off the points.
      if (t === 's') {
        const sw = switchAt(run.switches, nx, ny);
        if (!sw || exit !== sw.entry) {
          cart.lost = true;
          lost.push({ cart: ci, reason: 'derailed' });
          remaining[ci] = 0;
          progressed = true;
          continue;
        }
      }
      // Speed-2 hazards, judged on entry: a fast cart runs off the
      // points at a switch, derails on a curve, and overshoots its
      // smelter.
      if (cart.speed >= 2) {
        if (t === 's' || t === '/' || t === '\\') {
          cart.lost = true;
          lost.push({ cart: ci, reason: 'derailed' });
          remaining[ci] = 0;
          progressed = true;
          continue;
        }
        if (t === 'A' || t === 'B' || t === 'C') {
          cart.lost = true;
          lost.push({ cart: ci, reason: 'overshoot' });
          remaining[ci] = 0;
          progressed = true;
          continue;
        }
      }
      // Occupancy: another cart standing on the entered cell. If it
      // still has steps left it will move away, so wait; if it has
      // finished moving, this is a rear-end crash.
      const other = run.carts.findIndex((c, j) => j !== ci && !c.delivered && !c.lost && c.x === nx && c.y === ny);
      if (other >= 0) {
        if (remaining[other] <= 0) {
          cart.lost = true;
          run.carts[other].lost = true;
          lost.push({ cart: ci, reason: 'crash' }, { cart: other, reason: 'crash' });
          remaining[ci] = 0;
          remaining[other] = 0;
          progressed = true;
        }
        continue;
      }
      // Head-on swap: this cart stepped into the other's tick-start
      // cell while the other stepped into this cart's.
      const swap = run.carts.findIndex((c, j) => j !== ci && !c.delivered && !c.lost
        && startPos[j].x === nx && startPos[j].y === ny
        && c.x === startPos[ci].x && c.y === startPos[ci].y);
      if (swap >= 0) {
        cart.lost = true;
        run.carts[swap].lost = true;
        lost.push({ cart: ci, reason: 'crash' }, { cart: swap, reason: 'crash' });
        remaining[ci] = 0;
        remaining[swap] = 0;
        progressed = true;
        continue;
      }
      cart.x = nx;
      cart.y = ny;
      cart.dir = exit;
      remaining[ci] -= 1;
      progressed = true;
      if (t === 'A' || t === 'B' || t === 'C') {
        const ore = board.smelterOre[idx(board, nx, ny)];
        if (ore === cart.ore) {
          cart.delivered = true;
          delivered.push(ci);
        } else {
          cart.lost = true;
          lost.push({ cart: ci, reason: 'wrong' });
        }
        remaining[ci] = 0;
        continue;
      }
      if (t === 'D' || t === 'd') cart.wear = cart.wearMax;
      if (board.downhill.has(idx(board, nx, ny))) cart.gradeDown = true;
      if (board.uphill.has(idx(board, nx, ny))) cart.gradeUp = true;
    }
  }
  // A cart that still has steps left is deadlocked head-on with the
  // cart blocking it (each waits on the other) — that is a crash.
  for (let ci = 0; ci < run.carts.length; ci++) {
    const cart = run.carts[ci];
    if (cart.delivered || cart.lost || remaining[ci] <= 0) continue;
    const exit = trackExit(board, run.switches, cart.x, cart.y, cart.dir);
    if (!exit) continue;
    const nx = cart.x + DIRS[exit].dx;
    const ny = cart.y + DIRS[exit].dy;
    const other = run.carts.findIndex((c, j) => j !== ci && !c.delivered && !c.lost && c.x === nx && c.y === ny);
    if (other >= 0 && remaining[other] > 0) {
      cart.lost = true;
      run.carts[other].lost = true;
      lost.push({ cart: ci, reason: 'crash' }, { cart: other, reason: 'crash' });
      remaining[ci] = 0;
      remaining[other] = 0;
    }
  }
  for (const cart of run.carts) {
    if (!cart.delivered && !cart.lost) {
      if (cart.gradeDown) cart.speed = Math.min(2, cart.speed + 1);
      if (cart.gradeUp && cart.load === 'light') cart.speed = 1;
      cart.gradeDown = false;
      cart.gradeUp = false;
    }
  }
  return { delivered, lost };
}

// ---------------------------------------------------------------- actions
// Denial reasons (named, free, never silent):
//  'offboard' 'badcell' 'none' 'badtool'
//  switch: 'noswitch' (no points mechanism there)
//  brake: 'nocart' (no cart there) 'slow' (already crawling) 'worn'
//  (brakes worn below the pull's cost) 'done' (that cart is delivered)
//  shunt: 'nocart' 'done'
export function switchDenial(board, run, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  if (!switchAt(run.switches, x, y)) return 'noswitch';
  return null;
}

export function cartAt(run, x, y) {
  return run.carts.findIndex((c) => !c.delivered && !c.lost && c.x === x && c.y === y);
}

export function brakeDenial(board, run, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  const i = cartAt(run, x, y);
  if (i < 0) {
    if (run.carts.some((c) => c.delivered && c.x === x && c.y === y)) return 'done';
    return 'nocart';
  }
  const cart = run.carts[i];
  if (cart.speed <= 1) return 'slow';
  if (cart.wear < brakeCost(cart)) return 'worn';
  return null;
}

export function shuntDenial(board, run, x, y) {
  if (!inBounds(board, x, y)) return 'offboard';
  const i = cartAt(run, x, y);
  if (i < 0) {
    if (run.carts.some((c) => c.delivered && c.x === x && c.y === y)) return 'done';
    return 'nocart';
  }
  return null;
}

// Apply one action's direct effect (no tick). Assumes legality was
// checked. Returns the event kind.
function applyAction(run, tool, x, y) {
  if (tool === 'switch') {
    const sw = switchAt(run.switches, x, y);
    sw.state = sw.state === 'A' ? 'B' : 'A';
    return 'switch';
  }
  if (tool === 'brake') {
    const i = cartAt(run, x, y);
    const cart = run.carts[i];
    cart.wear -= brakeCost(cart);
    cart.speed = Math.max(1, cart.speed - 1);
    return 'brake';
  }
  if (tool === 'shunt') {
    const i = cartAt(run, x, y);
    run.carts[i].held = true;
    return 'shunt';
  }
  return 'wait';
}

// One player action, then the sim advances one tick.
//  - A successful action consumes the turn; denied actions cost 0,
//    change nothing, and NAME the reason (run.deniedReason).
//  - After the tick: a loss (derailed / overshoot / wrong / crash)
//    loses first (the mine is ruined even on a delivery tick); then
//    all carts delivered wins; then a missed deadline loses ('late');
//    then the spent budget loses ('budget').
// Returns true when the action happened.
export function act(run, tool, x, y) {
  run.deniedReason = null;
  run.lastEvent = null;
  if (run.phase !== 'playing') { run.deniedReason = 'none'; return false; }
  if (!TOOLS.includes(tool)) { run.deniedReason = 'badtool'; return false; }
  if (tool !== 'wait') {
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      run.deniedReason = 'badcell'; return false;
    }
  }
  const board = run.board;
  let denial = null;
  if (tool === 'switch') denial = switchDenial(board, run, x, y);
  else if (tool === 'brake') denial = brakeDenial(board, run, x, y);
  else if (tool === 'shunt') denial = shuntDenial(board, run, x, y);
  if (denial) { run.deniedReason = denial; return false; }

  const kind = applyAction(run, tool, x, y);
  run.turn += 1;

  const res = tick(run);
  run.lastEvent = {
    kind, tool, x: tool === 'wait' ? null : x, y: tool === 'wait' ? null : y,
    delivered: res.delivered,
    lost: res.lost,
    speeds: run.carts.map((c) => c.speed),
    wears: run.carts.map((c) => c.wear),
  };

  if (res.lost.length > 0) {
    run.phase = 'lost';
    run.failReason = res.lost.some((l) => l.reason === 'crash') ? 'crash' : res.lost[0].reason;
    finishScore(run);
  } else if (run.carts.every((c) => c.delivered)) {
    run.phase = 'won';
    finishScore(run);
  } else if (run.carts.some((c) => !c.delivered && !c.lost && run.turn >= c.deadline)) {
    // A deadline is about DELIVERY: the cart must be in its smelter
    // by the deadline turn. A cart delivered on its deadline turn
    // wins above (the win check runs first).
    run.phase = 'lost';
    run.failReason = 'late';
    finishScore(run);
  } else if (run.turn >= board.budget) {
    run.phase = 'lost';
    run.failReason = 'budget';
    finishScore(run);
  } else {
    finishScore(run);
  }
  return true;
}

// Deep-copy a run (bots and the UI demo replay use it to try
// candidate actions without touching the live run).
export function cloneRun(run) {
  const c = createRun(run.board);
  c.switches = run.switches.map((s) => ({ ...s, exits: { ...s.exits } }));
  c.carts = run.carts.map((c) => ({ ...c }));
  c.turn = run.turn;
  c.phase = run.phase;
  c.failReason = run.failReason;
  c.deniedReason = run.deniedReason;
  c.lastEvent = run.lastEvent
    ? {
      ...run.lastEvent,
      delivered: [...(run.lastEvent.delivered || [])],
      lost: (run.lastEvent.lost || []).map((l) => ({ ...l })),
      speeds: [...(run.lastEvent.speeds || [])],
      wears: [...(run.lastEvent.wears || [])],
    }
    : null;
  c.score = run.score;
  c.scoreParts = run.scoreParts ? { ...run.scoreParts } : null;
  return c;
}

// Every action the player could legally take right now (state, not
// advice — used by bots and the solver's action filter).
export function legalActions(board, run) {
  const out = [];
  for (let y = 0; y < board.rows; y++) {
    for (let x = 0; x < board.cols; x++) {
      if (!switchDenial(board, run, x, y)) out.push({ tool: 'switch', x, y });
      if (!brakeDenial(board, run, x, y)) out.push({ tool: 'brake', x, y });
      if (!shuntDenial(board, run, x, y)) out.push({ tool: 'shunt', x, y });
    }
  }
  out.push({ tool: 'wait' });
  return out;
}

// ---------------------------------------------------------------- solver
// Exact minimum-turn solver: iterative-deepening DFS (IDA*) over
// (switch states, cart positions + direction + speed + wear +
// delivered flags, turn) with every successful act() costing 1
// (denied acts are no-ops and never solver moves). Certifies each
// level's par under the FULL rules (track, switches, grades, brakes,
// wear, depot, deadlines modeled exactly as act() applies them).
// IDA* with a transposition table (hash -> max remaining depth already
// explored) keeps memory bounded; the first solution found at the
// shallowest depth limit is optimal. Deepening starts at an admissible
// lower bound instead of 1 — exact, since the bound never overestimates.
//
// Lower bound (admissible): the most ticks any one cart still owes —
// ceil(track distance to its smelter / 2), since a cart moves at most
// 2 cells per tick and the track distance ignores switch states. Setup
// the solver cannot see (flips, brakes, shunts) can only raise the
// true cost.
//
// Move pruning keeps the search complete for the par claim:
//  - switch: every points mechanism.
//  - brake: every cart at speed 2 with wear to pay.
//  - shunt: every cart at sea (holding one back can time a shared
//    switch or dodge a crash).
//  - wait: always (carts must be met on their lanes).
//
// Options (bot gates):
//  { onlySwitch: true } — switch/wait only (no brake, no shunt)
//  { onlyBrake: true }  — brake/wait only
//  { onlyShunt: true }  — shunt/wait only
//  { ignoreWear: true } — solve as if brakes never wore
//  { ignoreDeadlines: true } — solve as if deadlines were the budget
//  { maxStates: n }     — node cap (returns null past it)
//
// Returns { actions, path } where path is a list of {tool, x, y},
// or null if unsolvable within the budget.

function hashState(board, switches, carts, turn) {
  const switchBits = switches.map((s) => `${s.x},${s.y}${s.state}`).sort().join(';');
  return [
    switchBits,
    carts.map((c) => `${c.x},${c.y},${c.dir},${c.speed},${c.wear},${c.delivered ? '1' : '0'},${c.lost ? '1' : '0'}`).join(';'),
    turn,
  ].join('|');
}

function lowerBound(board, run) {
  let most = 0;
  for (const c of run.carts) {
    if (c.delivered || c.lost) continue;
    const target = smelterCellFor(board, c.ore);
    if (!target) return Infinity;
    const d = trackDistance(board, c.x, c.y, c.dir, target.x, target.y);
    if (d === Infinity) return Infinity;
    most = Math.max(most, Math.ceil(d / 2));
  }
  return most;
}

function solverMoves(board, run, opts) {
  const moves = [];
  const seenMove = new Set();
  const push = (tool, x, y, prio) => {
    const k = tool + ':' + (x ?? '') + ',' + (y ?? '');
    if (!seenMove.has(k)) { seenMove.add(k); moves.push({ tool, x, y, prio }); }
  };
  const switchOnly = !!opts.onlySwitch;
  const brakeOnly = !!opts.onlyBrake;
  const shuntOnly = !!opts.onlyShunt;
  if (!brakeOnly && !shuntOnly) {
    for (const s of run.switches) {
      if (!switchDenial(board, run, s.x, s.y)) push('switch', s.x, s.y, 1);
    }
  }
  if (!switchOnly && !shuntOnly) {
    for (const c of run.carts) {
      if (!c.delivered && !c.lost && !brakeDenial(board, run, c.x, c.y)) {
        push('brake', c.x, c.y, 1);
      }
    }
  }
  if (!switchOnly && !brakeOnly) {
    for (const c of run.carts) {
      if (!c.delivered && !c.lost && !shuntDenial(board, run, c.x, c.y)) {
        push('shunt', c.x, c.y, 4);
      }
    }
  }
  push('wait', undefined, undefined, 2);
  moves.sort((a, b) => a.prio - b.prio);
  return moves.map(({ tool, x, y }) => ({ tool, x, y }));
}

function solveFromState(board, start, maxTurns, opts = {}) {
  const maxNodes = opts.maxStates ?? 4000000;
  let sim = board;
  if (opts.ignoreDeadlines) {
    sim = { ...board, carts: board.carts.map((c) => ({ ...c, deadline: board.budget })) };
  }
  if (opts.ignoreWear) {
    sim = { ...sim, carts: board.carts.map((c) => ({ ...c, wear: 999, wearMax: 999 })) };
  }
  // The relaxation has to live on the search state's carts as well:
  // act() enforces deadlines and wear from run.carts, so relaxing
  // only the board's cart defs (sim.carts above) never took effect —
  // the search still ran under the real deadlines/wear and the M1
  // wear/deadline-blind checks re-solved the real problem. Relax the
  // DFS root's carts too, so the blind optima are real.
  const root = {
    switches: start.switches.map((sw) => ({ ...sw, exits: { ...sw.exits } })),
    carts: start.carts.map((c) => ({
      ...c,
      ...(opts.ignoreDeadlines ? { deadline: board.budget } : {}),
      ...(opts.ignoreWear ? { wear: 999, wearMax: 999 } : {}),
    })),
    turn: start.turn,
  };

  if (sim.carts.every((c, i) => root.carts[i].delivered)) {
    return { actions: 0, path: [] };
  }
  const tt = new Map();
  let nodes = 0;
  let capped = false;

  function cloneSim(s) {
    return {
      board: sim,
      switches: s.switches.map((sw) => ({ ...sw, exits: { ...sw.exits } })),
      carts: s.carts.map((c) => ({ ...c })),
      turn: s.turn,
      phase: 'playing',
      failReason: null,
      deniedReason: null,
      lastEvent: null,
      score: 0,
      scoreParts: null,
    };
  }

  // Child ordering: most carts delivered first, then closest to the
  // smelters (lowest remaining track distance), then most wear kept.
  function childScore(r) {
    const delivered = r.carts.filter((c) => c.delivered).length;
    let dist = 0;
    for (const c of r.carts) {
      if (c.delivered || c.lost) continue;
      const target = smelterCellFor(sim, c.ore);
      const d = target ? trackDistance(sim, c.x, c.y, c.dir, target.x, target.y) : Infinity;
      dist += d === Infinity ? 99 : d;
    }
    const wear = r.carts.reduce((a, c) => a + c.wear, 0);
    return -(delivered * 40 - dist + wear);
  }

  function dfs(s, g, limit, path) {
    if (g >= limit || capped) return false;
    // Admissible prune: even at two cells a tick the owed distance
    // cannot close in the turns left.
    const lb = lowerBound(sim, s);
    if (lb === Infinity || g + lb > limit) return false;
    const moves = solverMoves(sim, s, opts);
    const children = [];
    for (const mv of moves) {
      const child = cloneSim(s);
      const ok = act(child, mv.tool, mv.x, mv.y);
      if (!ok) continue;
      nodes += 1;
      if (nodes > maxNodes) { capped = true; return false; }
      if (child.phase === 'lost') continue;
      children.push({ mv, child, score: childScore(child) });
    }
    children.sort((a, b) => a.score - b.score);
    for (const c of children) {
      const remaining = limit - (g + 1);
      const key = hashState(sim, c.child.switches, c.child.carts, c.child.turn);
      const explored = tt.get(key);
      if (explored !== undefined && explored >= remaining) continue;
      path.push(c.mv);
      if (c.child.phase === 'won') return true;
      if (dfs(c.child, g + 1, limit, path)) return true;
      path.pop();
      tt.set(key, remaining);
    }
    return false;
  }

  const lb0 = lowerBound(sim, root);
  for (let limit = Math.max(1, lb0); limit <= maxTurns; limit++) {
    const path = [];
    if (dfs(root, 0, limit, path)) {
      return { actions: path.length, path: [...path] };
    }
    if (capped) return null;
  }
  return null;
}

export function solve(board, opts = {}) {
  const start = createRun(board);
  return solveFromState(board, start, board.budget, opts);
}

export function solveFrom(run, opts = {}) {
  if (run.phase !== 'playing') return null;
  const start = {
    switches: run.switches.map((s) => ({ ...s, exits: { ...s.exits } })),
    carts: run.carts.map((c) => ({ ...c })),
    turn: run.turn,
  };
  return solveFromState(run.board, start, run.board.budget - run.turn, opts);
}

// ---------------------------------------------------------------- save
export function defaultSave() {
  return {
    version: 1,
    unlocked: 1,
    best: {},
    settings: {
      volume: 0.8,
      shake: 100,
      music: true,
      sfx: true,
      muted: false,
      flash: true,
      textSize: 'normal',
      contrast: false,
    },
  };
}

export function serializeSave(save) {
  return JSON.stringify(save);
}

export function parseSave(text) {
  const base = defaultSave();
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object') return base;
    if (typeof data.unlocked === 'number') base.unlocked = clamp(Math.floor(data.unlocked), 1, LEVELS.length);
    if (data.best && typeof data.best === 'object') {
      for (const [k, v] of Object.entries(data.best)) {
        if (v && typeof v.score === 'number') {
          base.best[k] = {
            score: v.score,
            turns: typeof v.turns === 'number' ? v.turns : 0,
            rank: ['S', 'A', 'B'].includes(v.rank) ? v.rank : null,
          };
        }
      }
    }
    if (data.settings && typeof data.settings === 'object') {
      Object.assign(base.settings, data.settings);
    }
    return base;
  } catch {
    return base;
  }
}

export function recordBest(save, levelId, result) {
  const prev = save.best[levelId];
  if (!prev || result.score > prev.score) {
    save.best[levelId] = { score: result.score, turns: result.turns || 0, rank: result.rank || null };
  }
  if (result.won) {
    save.unlocked = Math.max(save.unlocked, Math.min(LEVELS.length, levelId + 1));
  }
  return save;
}

export function isLevelUnlocked(save, levelId) {
  return levelId <= (save.unlocked || 1);
}

// ---------------------------------------------------------------- feedback tiers
export const FEEDBACK_TIERS = {
  small: { trauma: [0.10, 0.20], hitStop: 0 },
  medium: { trauma: [0.30, 0.50], hitStop: 0.05 },
  large: { trauma: [0.70, 1.00], hitStop: 0.12 },
};
export const FEEDBACK = {
  switch: { tier: 'small', trauma: 0.12, hitStop: 0, sfx: 'switch', particles: 8, flash: 0 },
  brake: { tier: 'small', trauma: 0.14, hitStop: 0, sfx: 'brake', particles: 10, flash: 0 },
  shunt: { tier: 'small', trauma: 0.12, hitStop: 0, sfx: 'shunt', particles: 8, flash: 0 },
  wait: { tier: 'small', trauma: 0.10, hitStop: 0, sfx: 'wait', particles: 4, flash: 0 },
  deliver: { tier: 'small', trauma: 0.12, hitStop: 0, sfx: 'deliver', particles: 14, flash: 0.05 },
  denied: { tier: 'small', trauma: 0.16, hitStop: 0, sfx: 'denied', particles: 6, flash: 0 },
  derailed: { tier: 'medium', trauma: 0.40, hitStop: 0.05, sfx: 'derailed', particles: 24, flash: 0.12 },
  overshoot: { tier: 'medium', trauma: 0.36, hitStop: 0.05, sfx: 'overshoot', particles: 18, flash: 0.10 },
  wrong: { tier: 'medium', trauma: 0.40, hitStop: 0.05, sfx: 'wrong', particles: 24, flash: 0.12 },
  crash: { tier: 'large', trauma: 0.8, hitStop: 0.12, sfx: 'crash', particles: 40, flash: 0.2 },
  late: { tier: 'large', trauma: 0.8, hitStop: 0.12, sfx: 'late', particles: 40, flash: 0.2 },
  clear: { tier: 'large', trauma: 0.70, hitStop: 0.12, sfx: 'clear', particles: 50, flash: 0.2 },
  fail: { tier: 'large', trauma: 0.8, hitStop: 0.12, sfx: 'fail', particles: 40, flash: 0.25 },
  restart: { tier: 'small', trauma: 0.10, hitStop: 0, sfx: 'restart', particles: 6, flash: 0 },
};
