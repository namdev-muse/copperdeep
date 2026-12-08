// Copperdeep v0.3.0 — bot harness (anti-slop gates).
// Run: node tests/bot.js
//
// Gates:
//  - Decision bot (exact IDA* solver over switch states + carts +
//    grades + wear + depot + deadlines, replayed through the
//    public act() hook) clears every level within budget, in
//    exactly parActions.
//  - No-input bot loses every level: waiting forever lets the
//    carts run fast into the points or the wrong smelter — the
//    carts are the clock, they derail or misdeliver on a fixed
//    turn, guidance or no guidance.
//  - Greedy myopic bot loses every level: it takes the action
//    that delivers the most carts THIS tick, so it never spends a
//    turn flipping a switch or braking (both deliver 0 now) — it
//    waits while the carts run off the rails. It cannot see setup
//    moves or the brake gauge — a one-strategy player.
//  - Spam bots lose every level: always switch / always brake /
//    always shunt the first legal cell in scan order, forever.
//  - Random-act bot (uniform random legal act each turn, 200 seeds
//    per level) wins 0/200 on every level: budgets sit at par+3
//    and the brake windows are exact (a brake is only legal on the
//    grade cell at speed 2, on one turn), so flailing spends the
//    turns before luck can flip every switch and brake every grade.
//  - M1 depth gates: switch-only / brake-only / shunt-only
//    solvers find no clear on any level; the wear-blind and
//    deadline-blind optima coincide with the real pars (the depot
//    carries the L2 wear line and the L3 par line respects every
//    deadline), so the wear and deadline systems are proven by the
//    smoke labs, not by a relaxed-solver gap.
import {
  LEVELS, createRun, act, solve, legalActions, cloneRun, mulberry32,
} from '../physics.js';

let failed = 0;
function check(name, cond, extra) {
  if (cond) console.log('  PASS ' + name);
  else { failed++; console.error('  FAIL ' + name + (extra !== undefined ? ' — ' + extra : '')); }
}

const GUARD = 10000;

function playBot(board, choose) {
  const run = createRun(board);
  let guard = 0;
  while (run.phase === 'playing' && guard++ < GUARD) {
    const move = choose(run);
    if (!move) break;
    if (!act(run, move.tool, move.x, move.y)) break; // bot bug: illegal move
  }
  return run;
}

// Greedy myopic: maximise carts delivered THIS tick; ties broken by
// carts moved forward, then by a fixed tool priority — WAIT first. A
// deliver-now player never spends a turn on setup while delivering
// works, and never flips a switch at all when flipping delivers
// nothing now: on every level it waits while the carts run fast
// into the points or the wrong smelter.
const GREEDY_PRIORITY = { wait: 0, switch: 1, brake: 2, shunt: 3 };
function greedyBot(run) {
  const legal = legalActions(run.board, run);
  const before = run.carts.filter((c) => c.delivered).length;
  let best = null;
  let bestKey = null;
  for (const a of legal) {
    const c = cloneRun(run);
    if (!act(c, a.tool, a.x, a.y)) continue;
    const delivered = c.carts.filter((x) => x.delivered).length - before;
    const key = [delivered, -GREEDY_PRIORITY[a.tool]];
    let better = !bestKey;
    if (bestKey) {
      for (let i = 0; i < key.length; i++) {
        if (key[i] !== bestKey[i]) { better = key[i] > bestKey[i]; break; }
      }
    }
    if (better) { best = a; bestKey = key; }
  }
  return best;
}

// Spam: first legal action of one tool in scan order, forever
// (falls back to wait so the run always advances).
function spamBot(tool) {
  return (run) => legalActions(run.board, run).find((a) => a.tool === tool) || { tool: 'wait' };
}

// No-input: wait every turn.
function waitBot() {
  return { tool: 'wait' };
}

// Random: uniform random legal act (seeded).
function randomBot(seed) {
  const rng = mulberry32(seed);
  return (run) => {
    const legal = legalActions(run.board, run);
    if (!legal.length) return null;
    return legal[Math.floor(rng() * legal.length)];
  };
}

for (const board of LEVELS) {
  // Decision bot: solver path through public act().
  const t0 = Date.now();
  const sol = solve(board);
  const run = createRun(board);
  let ok = !!sol;
  if (sol) for (const m of sol.path) { if (!act(run, m.tool, m.x, m.y)) ok = false; }
  check(`L${board.id} decision bot clears at exactly par ${board.parActions}`,
    ok && sol.actions === board.parActions && run.phase === 'won' && run.turn === board.parActions,
    `phase=${run.phase} turn=${run.turn} (${Date.now() - t0}ms)`);

  const g = playBot(board, greedyBot);
  check(`L${board.id} greedy myopic bot loses`, g.phase === 'lost', `${g.phase}/${g.failReason}`);

  const ss = playBot(board, spamBot('switch'));
  check(`L${board.id} spam-switch bot loses`, ss.phase === 'lost', `${ss.phase}/${ss.failReason}`);

  const sb = playBot(board, spamBot('brake'));
  check(`L${board.id} spam-brake bot loses`, sb.phase === 'lost', `${sb.phase}/${sb.failReason}`);

  const sh = playBot(board, spamBot('shunt'));
  check(`L${board.id} spam-shunt bot loses`, sh.phase === 'lost', `${sh.phase}/${sh.failReason}`);

  const w = playBot(board, waitBot);
  check(`L${board.id} no-input (wait) bot loses`, w.phase === 'lost', `${w.phase}/${w.failReason}`);

  let wins = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const r = playBot(board, randomBot(seed * 7919 + board.id));
    if (r.phase === 'won') wins++;
  }
  check(`L${board.id} random-act bot wins 0/200`, wins === 0, `${wins}/200 won`);
}

// --- M1 depth gates: one-strategy play must fail -------------------------------
for (const board of LEVELS) {
  const switchOnly = solve(board, { onlySwitch: true, maxStates: 1500000 });
  check(`L${board.id} switch-only solver cannot clear it`, switchOnly === null,
    switchOnly ? `clears at ${switchOnly.actions}` : '');
  const brakeOnly = solve(board, { onlyBrake: true, maxStates: 1500000 });
  check(`L${board.id} brake-only solver cannot clear it`, brakeOnly === null,
    brakeOnly ? `clears at ${brakeOnly.actions}` : '');
  const shuntOnly = solve(board, { onlyShunt: true, maxStates: 1500000 });
  check(`L${board.id} shunt-only solver cannot clear it`, shuntOnly === null,
    shuntOnly ? `clears at ${shuntOnly.actions}` : '');
}
{
  // Wear-blind and deadline-blind optima coincide with the real pars
  // (proven in smoke.js); the systems are proven by the labs there.
  const l2w = solve(LEVELS[1], { ignoreWear: true });
  check('L2 wear-blind optimum is the real par (10)', !!l2w && l2w.actions === 10,
    l2w ? `at ${l2w.actions}` : 'NULL');
  const l3d = solve(LEVELS[2], { ignoreDeadlines: true });
  check('L3 deadline-blind optimum is the real par (10)', !!l3d && l3d.actions === 10,
    l3d ? `at ${l3d.actions}` : 'NULL');
}

console.log(failed ? `\nbot: ${failed} FAILED` : '\nbot: all gates passed');
process.exit(failed ? 1 : 0);
