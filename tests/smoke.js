// Copperdeep v0.4.0 — smoke tests for the pure sim (physics.js).
// Run: node tests/smoke.js
import {
  VERSION, SAVE_KEY, TOOLS, SCORE,
  parseLevel, LEVELS, levelById, idx, curveExit,
  createRun, startRun, act, solve, rankFor, cloneRun,
  switchDenial, brakeDenial, shuntDenial, cartAt, legalActions,
  defaultSave, serializeSave, parseSave, recordBest, isLevelUnlocked,
  FEEDBACK, FEEDBACK_TIERS,
} from '../physics.js';

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}

console.log('smoke: Copperdeep ' + VERSION);
check('version is 0.4.0', VERSION === '0.4.0', VERSION);
check('save key is copperdeep-save-v1', SAVE_KEY === 'copperdeep-save-v1', SAVE_KEY);
check('tools are switch+brake+shunt+wait', TOOLS.join(',') === 'switch,brake,shunt,wait', TOOLS.join(','));
check('score parts are clear 1000 / cart 300 / spare 50',
  SCORE.clear === 1000 && SCORE.cart === 300 && SCORE.spareTurn === 50);

// --- level data sanity --------------------------------------------------------
check('12 levels defined (M2)', LEVELS.length === 12);
check('solver pars 7, 10, 10, 11..21 (strictly increasing from L3; M4 retune: L10 18, L11 19, L12 21)',
  LEVELS.map((b) => b.parActions).join(',') === '7,10,10,11,12,13,14,15,16,18,19,21',
  LEVELS.map((b) => b.parActions).join(','));
check('budgets are par+3 on every level (tight enough that flailing cannot recover)',
  LEVELS.every((b) => b.budget === b.parActions + 3),
  LEVELS.map((b) => b.budget).join(','));
check('level sizes fit 14x8 or smaller',
  LEVELS.every((b) => b.cols <= 14 && b.rows <= 8),
  LEVELS.map((b) => `${b.cols}x${b.rows}`).join(','));
check('cart counts 1, 1, 3, 2, 2, 3, 3, 3, 1, 2, 1, 1',
  LEVELS.map((b) => b.carts.length).join(',') === '1,1,3,2,2,3,3,3,1,2,1,1',
  LEVELS.map((b) => b.carts.length).join(','));
check('deadlines: L1 11 (past the budget, no bite); L2 12; L3 10/12/13',
  LEVELS[0].carts[0].deadline === 11
  && LEVELS[1].carts[0].deadline === 12
  && LEVELS[2].carts.map((c) => c.deadline).join(',') === '10,12,13',
  LEVELS.map((b) => b.carts.map((c) => c.deadline).join(',')).join(' | '));
check('deadlines never exceed budget+1 (a deadline past the budget cannot bite)',
  LEVELS.every((b) => b.carts.every((c) => c.deadline <= b.budget + 1)));
check('M4 retune pinned: L10 copper deadline 7; L11 iron wearMax 5 (depot load-bearing); L12 deadline 22, 3 grades',
  LEVELS[9].carts[0].deadline === 7
  && LEVELS[10].carts[0].wearMax === 5
  && LEVELS[11].carts[0].deadline === 22
  && LEVELS[11].downhill.size === 3,
  `L10 dl=${LEVELS[9].carts[0].deadline} L11 wearMax=${LEVELS[10].carts[0].wearMax} L12 dl=${LEVELS[11].carts[0].deadline} grades=${LEVELS[11].downhill.size}`);
check('M4 solver relaxation is real (blind optima sit below the real pars — the M1 checks were vacuous before the root-cart fix)',
  solve(LEVELS[9], { ignoreDeadlines: true }).actions === 17
  && solve(LEVELS[10], { ignoreWear: true }).actions === 18,
  `L10 dl-blind=${solve(LEVELS[9], { ignoreDeadlines: true }).actions} L11 wear-blind=${solve(LEVELS[10], { ignoreWear: true }).actions}`);
check('every level starts unwon (no free win)',
  LEVELS.every((b) => { const r = createRun(b); return r.phase === 'playing' && r.carts.every((c) => !c.delivered && !c.lost); }));
check('parPath length matches parActions on every level',
  LEVELS.every((b) => b.parPath.length === b.parActions));
check('levelById finds each level', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].every((id) => levelById(id).id === id));

// --- curve unit check ---------------------------------------------------------
check('curveExit: / turns N->E, E->N, S->W, W->S; \\ turns N->W, W->N, S->E, E->S',
  curveExit('N', '/') === 'E' && curveExit('E', '/') === 'N' && curveExit('S', '/') === 'W' && curveExit('W', '/') === 'S'
  && curveExit('N', '\\') === 'W' && curveExit('W', '\\') === 'N' && curveExit('S', '\\') === 'E' && curveExit('E', '\\') === 'S');

// --- par certification (exact solver) + parPath replay ------------------------
for (const board of LEVELS) {
  const t0 = Date.now();
  const sol = solve(board);
  check(`L${board.id} solver certifies par ${board.parActions}`,
    !!sol && sol.actions === board.parActions,
    sol ? `got ${sol.actions}` : 'NULL');
  console.log(`    (L${board.id} solve took ${Date.now() - t0}ms)`);
  const run = createRun(board);
  let ok = true;
  for (const m of board.parPath) { if (!act(run, m.tool, m.x, m.y)) ok = false; }
  check(`L${board.id} parPath replays to a win at par`, ok && run.phase === 'won' && run.turn === board.parActions,
    `phase=${run.phase} turn=${run.turn}`);
  check(`L${board.id} par replay ranks S`, rankFor(run) === 'S', rankFor(run));
}
check('scores at par follow clear + carts + spare on every level', (() => {
  return LEVELS.every((b) => {
    const run = createRun(b);
    for (const m of b.parPath) act(run, m.tool, m.x, m.y);
    const p = run.scoreParts;
    return p && p.clear === SCORE.clear && p.carts === b.carts.length * SCORE.cart
      && p.clear + p.carts + p.spare === run.score;
  });
})(), LEVELS.map((b) => {
  const run = createRun(b);
  for (const m of b.parPath) act(run, m.tool, m.x, m.y);
  return run.score;
}).join(','));
check('scores at par are 1450 / 1450 / 2050 / 1750 / 1750 / 2050 / 2050 / 2050 / 1450 / 1750 / 1450 / 1450', (() => {
  const scores = LEVELS.map((b) => {
    const run = createRun(b);
    for (const m of b.parPath) act(run, m.tool, m.x, m.y);
    return run.score;
  });
  return scores.join(',') === '1450,1450,2050,1750,1750,2050,2050,2050,1450,1750,1450,1450';
})());

// --- core sim rules -------------------------------------------------------------
const L1 = LEVELS[0];
const L2 = LEVELS[1];
const L3 = LEVELS[2];
{
  // L1: the cart gains speed on the grade, the brake is thrown the
  // turn after, and the two switches turn her north to the copper
  // smelter.
  const run = createRun(L1);
  check('L1: cart starts at (1,3) east, speed 1, wear 4/4',
    run.carts[0].x === 1 && run.carts[0].y === 3 && run.carts[0].dir === 'E'
    && run.carts[0].speed === 1 && run.carts[0].wear === 4);
  act(run, 'wait'); // (2,3) downhill -> speed 2
  check('L1: rolling onto a grade gains speed (1 -> 2)',
    run.carts[0].x === 2 && run.carts[0].speed === 2, `x=${run.carts[0].x} speed=${run.carts[0].speed}`);
  act(run, 'brake', 2, 3); // wear 4 -> 3, speed 1, cart to (3,3)
  check('L1: a light brake costs 1 wear and drops speed to 1',
    run.carts[0].wear === 3 && run.carts[0].speed === 1 && run.carts[0].x === 3,
    `wear=${run.carts[0].wear} speed=${run.carts[0].speed} x=${run.carts[0].x}`);
  act(run, 'switch', 4, 3);
  check('L1: flipping S1 leaves her on the points still travelling east (she turns when she leaves them)',
    run.carts[0].x === 4 && run.carts[0].y === 3 && run.carts[0].dir === 'E',
    `(${run.carts[0].x},${run.carts[0].y}) dir=${run.carts[0].dir}`);
  act(run, 'switch', 4, 1);
  check('L1: she exits S1 north onto the grade (4,2) and gains speed',
    run.carts[0].x === 4 && run.carts[0].y === 2 && run.carts[0].dir === 'N' && run.carts[0].speed === 2,
    `(${run.carts[0].x},${run.carts[0].y}) dir=${run.carts[0].dir} speed=${run.carts[0].speed}`);
  act(run, 'brake', 4, 2);
  check('L1: the second brake lands on the grade (wear 2, on S2 — and the grade under S2 gains speed again)',
    run.carts[0].wear === 2 && run.carts[0].speed === 2 && run.carts[0].x === 4 && run.carts[0].y === 1,
    `wear=${run.carts[0].wear} speed=${run.carts[0].speed}`);
  act(run, 'brake', 4, 1);
  check('L1: the third brake spends wear on the points (wear 1, on the last grade — which gains speed again)',
    run.carts[0].wear === 1 && run.carts[0].speed === 2 && run.carts[0].x === 5 && run.carts[0].y === 1,
    `wear=${run.carts[0].wear} speed=${run.carts[0].speed}`);
  act(run, 'brake', 5, 1);
  check('L1: the fourth brake spends the last wear and she rolls into the copper smelter (won)',
    run.phase === 'won' && run.carts[0].delivered && run.carts[0].wear === 0 && run.turn === 7,
    `${run.phase} wear=${run.carts[0].wear} turn=${run.turn}`);
}
{
  // L1, no brake: rolling fast into the points derails her.
  const run = createRun(L1);
  act(run, 'wait');
  act(run, 'wait'); // speed 2 into S1
  check('L1: no brake — a speed-2 cart entering a switch derails',
    run.phase === 'lost' && run.failReason === 'derailed', `${run.phase}/${run.failReason} turn=${run.turn}`);
}
{
  // L1, switches never thrown: she runs east to the iron smelter.
  const run = createRun(L1);
  for (const m of [
    { tool: 'wait' }, { tool: 'brake', x: 2, y: 3 },
    { tool: 'wait' }, { tool: 'wait' }, { tool: 'wait' },
    { tool: 'wait' }, { tool: 'wait' }, { tool: 'wait' },
  ]) act(run, m.tool, m.x, m.y);
  check('L1: copper into the iron smelter is lost (wrong)',
    run.phase === 'lost' && run.failReason === 'wrong', `${run.phase}/${run.failReason} turn=${run.turn}`);
}
{
  // L1, last brake skipped: she overshoots the smelter at speed 2.
  const run = createRun(L1);
  for (const m of [
    { tool: 'wait' }, { tool: 'brake', x: 2, y: 3 },
    { tool: 'switch', x: 4, y: 3 }, { tool: 'switch', x: 4, y: 1 },
    { tool: 'brake', x: 4, y: 2 }, { tool: 'brake', x: 4, y: 1 },
    { tool: 'wait' },
  ]) act(run, m.tool, m.x, m.y);
  check('L1: a speed-2 cart entering its smelter overshoots',
    run.phase === 'lost' && run.failReason === 'overshoot', `${run.phase}/${run.failReason} turn=${run.turn}`);
}
{
  // L2: a heavy brake costs 2 wear, and the depot services them.
  const run = createRun(L2);
  act(run, 'wait'); act(run, 'wait'); act(run, 'wait'); // (5,5) at speed 2
  check('L2: the heavy cart rides the long drop at speed 2',
    run.carts[0].x === 5 && run.carts[0].speed === 2, `x=${run.carts[0].x} speed=${run.carts[0].speed}`);
  act(run, 'brake', 5, 5);
  check('L2: a heavy brake costs 2 wear (4 -> 2)',
    run.carts[0].wear === 2, `wear=${run.carts[0].wear}`);
  act(run, 'wait'); // curve
  act(run, 'switch', 9, 3); // set the far points east while she climbs
  check('L2: she exits the curve north onto the grade (7,4) and gains speed',
    run.carts[0].x === 7 && run.carts[0].y === 4 && run.carts[0].speed === 2,
    `(${run.carts[0].x},${run.carts[0].y}) speed=${run.carts[0].speed}`);
  act(run, 'brake', 7, 4);
  check('L2: the second heavy brake spends the last wear (2 -> 0)',
    run.carts[0].wear === 0 && run.carts[0].x === 7 && run.carts[0].y === 3,
    `wear=${run.carts[0].wear} (${run.carts[0].x},${run.carts[0].y})`);
  act(run, 'switch', 7, 3);
  check('L2: the depot at (8,3) services the brakes back to full (0 -> 4)',
    run.carts[0].wear === 4 && run.carts[0].x === 8 && run.carts[0].y === 3,
    `wear=${run.carts[0].wear}`);
  check('L2: the grade under the depot gains her speed again',
    run.carts[0].speed === 2, `speed=${run.carts[0].speed}`);
  act(run, 'brake', 8, 3);
  check('L2: the depot-grade brake costs 2 (4 -> 2) and she rolls onto the last grade',
    run.carts[0].wear === 2 && run.carts[0].x === 9 && run.carts[0].y === 3 && run.carts[0].speed === 2,
    `wear=${run.carts[0].wear} (${run.carts[0].x},${run.carts[0].y}) speed=${run.carts[0].speed}`);
  act(run, 'brake', 9, 3);
  check('L2: she rolls into the iron smelter (won)',
    run.phase === 'won' && run.carts[0].delivered && run.turn === 10, `${run.phase} turn=${run.turn}`);
}
{
  // L2, switch never thrown: she runs north to the copper smelter.
  const run = createRun(L2);
  for (const m of [
    { tool: 'wait' }, { tool: 'wait' }, { tool: 'wait' },
    { tool: 'brake', x: 5, y: 5 }, { tool: 'wait' }, { tool: 'wait' },
    { tool: 'brake', x: 7, y: 4 }, { tool: 'wait' }, { tool: 'wait' },
  ]) act(run, m.tool, m.x, m.y);
  check('L2: iron into the copper smelter is lost (wrong)',
    run.phase === 'lost' && run.failReason === 'wrong', `${run.phase}/${run.failReason} turn=${run.turn}`);
}
{
  // L3: the shunt holds the copper cart one tick so the two brake
  // windows land on different turns.
  const run = createRun(L3);
  act(run, 'wait'); act(run, 'wait'); act(run, 'wait');
  act(run, 'switch', 5, 4);
  act(run, 'shunt', 5, 4);
  check('L3: the shunt holds the copper cart at (5,4) while the others advance',
    run.carts[0].x === 5 && run.carts[0].y === 4
    && run.carts[1].x === 6 && run.carts[1].y === 3
    && run.carts[2].x === 9 && run.carts[2].y === 4,
    run.carts.map((c) => `(${c.x},${c.y})`).join(' '));
  check('L3: a held cart is not lost and the run is still playing',
    run.phase === 'playing' && !run.carts[0].lost);
  for (const m of [
    { tool: 'switch', x: 5, y: 3 }, { tool: 'brake', x: 11, y: 4 },
    { tool: 'brake', x: 5, y: 2 }, { tool: 'wait' }, { tool: 'wait' },
  ]) act(run, m.tool, m.x, m.y);
  check('L3: the staggered line wins at par (all three delivered)',
    run.phase === 'won' && run.carts.every((c) => c.delivered) && run.turn === 10,
    `${run.phase} turn=${run.turn}`);
}
{
  // L3, no shunt: the copper cart reaches the shared switch on the
  // same turn the iron cart needs the brake — both windows collide
  // and the line cannot clear at par (the solver proves 10 is the
  // floor, and the shunt is what makes 10 possible).
  const run = createRun(L3);
  for (const m of [
    { tool: 'wait' }, { tool: 'wait' }, { tool: 'wait' },
    { tool: 'switch', x: 5, y: 4 }, { tool: 'wait' },
    { tool: 'switch', x: 5, y: 3 }, { tool: 'brake', x: 11, y: 4 },
    { tool: 'brake', x: 5, y: 2 }, { tool: 'wait' }, { tool: 'wait' },
  ]) act(run, m.tool, m.x, m.y);
  check('L3: the no-shunt line does NOT win at par (the shunt is load-bearing)',
    run.phase !== 'won' || run.turn > 10, `${run.phase} turn=${run.turn}`);
}

// --- wear / depot / uphill labs (custom levels) ------------------------------
{
  // 'worn': a heavy cart with wearMax 3 can brake once (cost 2,
  // wear 1 left) but not twice — the second brake is denied.
  const board = parseLevel({
    id: 90, name: 'Worn Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '###########',
      '#--------A#',
      '###########',
    ],
    downhill: ['2,1', '5,1'],
    carts: [{ x: 1, y: 1, dir: 'E', ore: 'copper', load: 'heavy', speed: 1, wear: 3, wearMax: 3, deadline: 20, name: 'Heavy' }],
  });
  const run = createRun(board);
  act(run, 'wait'); // (2,1) grade -> speed 2
  check('worn lab: heavy cart gains speed on the grade',
    run.carts[0].speed === 2);
  act(run, 'brake', 2, 1);
  check('worn lab: first heavy brake costs 2 (wear 3 -> 1)',
    run.carts[0].wear === 1, `wear=${run.carts[0].wear}`);
  act(run, 'wait'); act(run, 'wait'); // (5,1) grade -> speed 2
  check('worn lab: second grade gains speed again',
    run.carts[0].speed === 2 && run.carts[0].x === 5, `x=${run.carts[0].x} speed=${run.carts[0].speed}`);
  check('worn lab: a second heavy brake with wear 1 < cost 2 is denied (worn)',
    act(run, 'brake', 5, 1) === false && run.deniedReason === 'worn', run.deniedReason);
  check('worn lab: the denial cost no turn', run.turn === 4, `turn=${run.turn}`);
}
{
  // Uphill: a light cart drops to speed 1 on an uphill grade; a
  // heavy cart holds its speed.
  const board = parseLevel({
    id: 91, name: 'Uphill Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '############',
      '#--------A-#',
      '#..........#',
      '#--------B-#',
      '############',
    ],
    downhill: ['2,1', '2,3'],
    uphill: ['4,1', '4,3'],
    carts: [
      { x: 1, y: 1, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 20, name: 'Light' },
      { x: 1, y: 3, dir: 'E', ore: 'iron', load: 'heavy', speed: 1, wear: 3, wearMax: 3, deadline: 20, name: 'Heavy' },
    ],
  });
  const run = createRun(board);
  act(run, 'wait'); // both onto their grades -> speed 2
  check('uphill lab: both carts gain speed on the downhill',
    run.carts[0].speed === 2 && run.carts[1].speed === 2,
    run.carts.map((c) => c.speed).join(','));
  act(run, 'wait'); // both onto the uphill cells
  check('uphill lab: the light cart drops to speed 1, the heavy cart holds speed 2',
    run.carts[0].speed === 1 && run.carts[1].speed === 2,
    run.carts.map((c) => c.speed).join(','));
}
{
  // Crash: a speed-2 follower rear-ends a speed-1 leader.
  const board = parseLevel({
    id: 92, name: 'Crash Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '#########',
      '#------A#',
      '#########',
    ],
    downhill: ['2,1'],
    carts: [
      { x: 1, y: 1, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 20, name: 'Rear' },
      { x: 3, y: 1, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 20, name: 'Leader' },
    ],
  });
  const run = createRun(board);
  act(run, 'wait'); act(run, 'wait');
  check('crash lab: the follower closes on the leader without crashing yet',
    run.phase === 'playing', `${run.phase}/${run.failReason}`);
  act(run, 'wait');
  check('crash lab: the follower rear-ends the leader (crash)',
    run.phase === 'lost' && run.failReason === 'crash', `${run.phase}/${run.failReason} turn=${run.turn}`);
  check('crash lab: both carts are lost',
    run.carts.every((c) => c.lost));
}
{
  // 'late': a cart undelivered at its deadline turn is lost.
  const board = parseLevel({
    id: 93, name: 'Late Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '#########',
      '#-----A-#',
      '#########',
    ],
    carts: [{ x: 1, y: 1, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 2, name: 'Late' }],
  });
  const run = createRun(board);
  act(run, 'wait');
  act(run, 'wait');
  check('late lab: undelivered at the deadline turn loses (late)',
    run.phase === 'lost' && run.failReason === 'late', `${run.phase}/${run.failReason} turn=${run.turn}`);
}
{
  // Delivery ON the deadline turn still wins (win checked before late).
  const board = parseLevel({
    id: 94, name: 'Deadline Win Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '#########',
      '#---A---#',
      '#########',
    ],
    carts: [{ x: 1, y: 1, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 3, name: 'OnTime' }],
  });
  const run = createRun(board);
  act(run, 'wait'); act(run, 'wait'); act(run, 'wait');
  check('deadline win lab: delivered on the deadline turn wins',
    run.phase === 'won' && run.turn === 3, `${run.phase} turn=${run.turn}`);
}
{
  // Budget: the shift ends with a cart still at sea.
  const board = parseLevel({
    id: 95, name: 'Budget Lab', hint: '', budget: 2, parActions: 0,
    map: [
      '#########',
      '#-----A-#',
      '#########',
    ],
    carts: [{ x: 1, y: 1, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 20, name: 'Slow' }],
  });
  const run = createRun(board);
  act(run, 'wait'); act(run, 'wait');
  check('budget lab: budget spent with a cart at sea loses (budget)',
    run.phase === 'lost' && run.failReason === 'budget', `${run.phase}/${run.failReason} turn=${run.turn}`);
}
{
  // Winning on the LAST budget turn still wins (win checked before budget).
  const board = parseLevel({
    id: 96, name: 'Last Turn Lab', hint: '', budget: 3, parActions: 0,
    map: [
      '#########',
      '#---A---#',
      '#########',
    ],
    carts: [{ x: 1, y: 1, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 20, name: 'Last' }],
  });
  const run = createRun(board);
  act(run, 'wait'); act(run, 'wait'); act(run, 'wait');
  check('last turn lab: delivering on the last budget turn wins',
    run.phase === 'won' && run.turn === 3, `${run.phase} turn=${run.turn}`);
}
{
  // Loss beats a win on the same tick.
  const board = parseLevel({
    id: 97, name: 'Loss Wins Lab', hint: '', budget: 20, parActions: 0,
    map: [
      '#########',
      '#-----A-#',
      '#.......#',
      '#-----B-#',
      '#########',
    ],
    carts: [
      { x: 5, y: 1, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 20, name: 'First' },
      { x: 5, y: 3, dir: 'E', ore: 'copper', load: 'light', speed: 1, wear: 3, wearMax: 3, deadline: 20, name: 'Second' },
    ],
  });
  const run = createRun(board);
  act(run, 'wait'); act(run, 'wait');
  check('loss-wins lab: a wrong delivery on the winning tick still loses',
    run.phase === 'lost' && run.failReason === 'wrong', `${run.phase}/${run.failReason}`);
}

// --- denials (named, free, state untouched) -------------------------------------
{
  const run = createRun(L1);
  const before = JSON.stringify([run.switches, run.carts.map((c) => [c.x, c.y, c.speed, c.wear])]);
  const cases = [
    ['switch', -1, 0, 'offboard'], ['switch', 99, 0, 'offboard'],
    ['switch', NaN, 0, 'badcell'], ['switch', 'x', 0, 'badcell'],
    ['spin', 4, 3, 'badtool'],
    ['switch', 1, 1, 'noswitch'], ['switch', 2, 3, 'noswitch'],
    ['brake', 1, 1, 'nocart'], ['shunt', 1, 1, 'nocart'],
    ['brake', 1, 3, 'slow'], // cart at speed 1
    ['shunt', 1, 3, null], // shunting the cart is legal (consumes a turn — handled below)
  ];
  for (const [tool, x, y, want] of cases) {
    if (want === null) continue;
    check(`denial ${tool}(${x},${y}) -> ${want}`,
      act(run, tool, x, y) === false && run.deniedReason === want,
      run.deniedReason);
  }
  check('denials cost nothing (turn + state unchanged)',
    run.turn === 0 && JSON.stringify([run.switches, run.carts.map((c) => [c.x, c.y, c.speed, c.wear])]) === before);
}
{
  const run = createRun(L1);
  for (const m of L1.parPath) act(run, m.tool, m.x, m.y);
  check('denial after game over -> none', run.phase === 'won' && act(run, 'switch', 4, 3) === false && run.deniedReason === 'none');
}
{
  // 'done': braking a delivered cart while the run continues (L3,
  // after the copper cart is in her smelter on turn 9, the iron
  // cart is still at sea).
  const run = createRun(L3);
  for (const m of L3.parPath.slice(0, 9)) act(run, m.tool, m.x, m.y);
  check('L3: copper is delivered on turn 9 while iron is still at sea',
    run.phase === 'playing' && run.carts[0].delivered && !run.carts[2].delivered,
    `${run.phase} delivered=${run.carts.map((c) => c.delivered)}`);
  check('braking a delivered cart is denied (done)',
    act(run, 'brake', 4, 1) === false && run.deniedReason === 'done', run.deniedReason);
  check('shunting a delivered cart is denied (done)',
    act(run, 'shunt', 4, 1) === false && run.deniedReason === 'done', run.deniedReason);
}
check('denial helpers agree with act (legalActions non-empty at start)',
  legalActions(L1, createRun(L1)).length > 0
  && switchDenial(L1, createRun(L1), 4, 3) === null
  && brakeDenial(L1, createRun(L1), 1, 1) === 'nocart'
  && shuntDenial(L1, createRun(L1), 1, 3) === null
  && cartAt(createRun(L1), 1, 3) === 0);

// --- ranks ------------------------------------------------------------------------
check('rank thresholds S<=par+1, A<=par+4, B beyond', (() => {
  const mk = (turn) => ({ phase: 'won', turn, board: { parActions: 7 } });
  return rankFor(mk(7)) === 'S' && rankFor(mk(8)) === 'S' && rankFor(mk(9)) === 'A'
    && rankFor(mk(11)) === 'A' && rankFor(mk(12)) === 'B'
    && rankFor({ phase: 'lost', turn: 7, board: { parActions: 7 } }) === null;
})());

// --- save ---------------------------------------------------------------------------
{
  const save = defaultSave();
  check('default save: unlocked 1, no bests', save.unlocked === 1 && Object.keys(save.best).length === 0);
  const round = parseSave(serializeSave(save));
  check('save roundtrip preserves shape', round.unlocked === 1 && round.settings.volume === 0.8);
  check('garbage save text -> defaults', parseSave('not json{').unlocked === 1);
  check('null save text -> defaults', parseSave(null).unlocked === 1);
  recordBest(save, 1, { score: 1450, turns: 7, rank: 'S', won: true });
  check('recordBest stores best + unlocks next level',
    save.best[1].score === 1450 && save.unlocked === 2);
  recordBest(save, 1, { score: 100, turns: 9, rank: 'B', won: true });
  check('recordBest keeps the better score', save.best[1].score === 1450);
  check('isLevelUnlocked gates by progress',
    isLevelUnlocked(save, 1) && isLevelUnlocked(save, 2) && !isLevelUnlocked(save, 3));
}

// --- determinism ----------------------------------------------------------------------
{
  const a = createRun(L3);
  const b = createRun(L3);
  for (const m of L3.parPath) { act(a, m.tool, m.x, m.y); act(b, m.tool, m.x, m.y); }
  check('sim is deterministic (same actions -> same state)',
    JSON.stringify(a.switches) === JSON.stringify(b.switches)
    && a.carts.map((c) => [c.x, c.y, c.speed, c.wear].join(',')).join(';')
      === b.carts.map((c) => [c.x, c.y, c.speed, c.wear].join(',')).join(';')
    && a.score === b.score && a.turn === b.turn);
}
check('cloneRun copies state without aliasing', (() => {
  const a = createRun(L1);
  act(a, 'wait');
  const c = cloneRun(a);
  act(c, 'brake', 2, 3);
  return a.carts[0].wear === 4 && c.carts[0].wear === 3 && a.turn === c.turn - 1;
})());

// --- seeded systems: brake wear + order schedule (locked in M1 UI, live in sim) ---
{
  // Wear-blind: the L2 optimum is the same with free brakes — the
  // depot, not the wear, carries the par line. The wear system is
  // proven by the worn lab above; the relaxed solver is not a screen.
  const blind = solve(L2, { ignoreWear: true });
  check('wear-blind solver finds the same par (10) on L2', !!blind && blind.actions === 10,
    blind ? `at ${blind.actions}` : 'NULL');
  if (blind) {
    const r2 = createRun(L2);
    for (const m of blind.path) act(r2, m.tool, m.x, m.y);
    check('wear-blind plan replays to a win under real wear',
      r2.phase === 'won', `${r2.phase}/${r2.failReason}`);
  }
}
{
  // Deadline-blind: the L3 optimum is the same without deadlines —
  // the par line delivers the copper cart on turn 9 against a
  // turn-10 deadline, so the schedule does not bind the optimum.
  // The deadline system is proven by the late lab above.
  const blind = solve(L3, { ignoreDeadlines: true });
  check('deadline-blind solver finds the same par (10) on L3', !!blind && blind.actions === 10,
    blind ? `at ${blind.actions}` : 'NULL');
  if (blind) {
    const r2 = createRun(L3);
    for (const m of blind.path) act(r2, m.tool, m.x, m.y);
    check('deadline-blind plan replays to a win under real deadlines',
      r2.phase === 'won', `${r2.phase}/${r2.failReason}`);
  }
}

// --- M1 feel data: lastEvent completeness + feedback tiers -------------------
{
  const run = createRun(L1);
  for (const m of L1.parPath) act(run, m.tool, m.x, m.y);
  const ev = run.lastEvent;
  check('M1: lastEvent carries kind/tool/x/y + delivered/lost/speeds/wears',
    ev && ev.kind === 'brake' && ev.tool === 'brake' && ev.x === 5 && ev.y === 1
    && Array.isArray(ev.delivered) && ev.delivered.length === 1 && ev.delivered[0] === 0
    && Array.isArray(ev.lost) && ev.lost.length === 0
    && Array.isArray(ev.speeds) && ev.speeds[0] === 1
    && Array.isArray(ev.wears) && ev.wears[0] === 0,
    JSON.stringify(ev));
}
check('M1: every event has a feedback bundle (switch/brake/shunt/wait/deliver/denied/derailed/overshoot/wrong/crash/late/clear/fail/restart)',
  ['switch', 'brake', 'shunt', 'wait', 'deliver', 'denied', 'derailed', 'overshoot', 'wrong', 'crash', 'late', 'clear', 'fail', 'restart']
    .every((k) => FEEDBACK[k] && FEEDBACK[k].tier && typeof FEEDBACK[k].trauma === 'number' && FEEDBACK[k].sfx && typeof FEEDBACK[k].particles === 'number'));
check('M3: every coordinate in every hint names a real switch, depot, smelter or grade cell (M2 hints were off by one)', LEVELS.every((b) => {
  const toks = [...b.hint.matchAll(/\b([A-N])(\d+)\b/g)];
  return toks.every(([, col, row]) => {
    const x = col.charCodeAt(0) - 65, y = Number(row) - 1;
    const i = y * b.cols + x;
    const t = b.terrain[i];
    return b.switches.some((s) => s.x === x && s.y === y)
      || t === 'D' || t === 'd' || ['A', 'B', 'C'].includes(t)
      || b.downhill.has(i) || b.uphill.has(i);
  });
}));
check('M1: feedback trauma stays inside its tier band', Object.entries(FEEDBACK).every(([k, f]) => {
  const band = FEEDBACK_TIERS[f.tier];
  return band && f.trauma >= band.trauma[0] && f.trauma <= band.trauma[1] && f.hitStop === band.hitStop;
}));

// --- startRun -------------------------------------------------------------------------
check('startRun creates a fresh run for a level id', (() => {
  const r = startRun(2);
  return r.board.id === 2 && r.phase === 'playing' && r.turn === 0;
})());

console.log(`\nsmoke: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
