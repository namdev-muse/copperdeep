// Copperdeep v0.4.0 — bot harness (anti-slop gates).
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
//  - M4 depth gates: switch-only / brake-only / shunt-only
//    solvers find no clear on any level. The DEADLINE-BLIND bot
//    (solves ignoring deadlines, replays through the real sim)
//    loses L10 'late' — copper owes turn 7 and the blind optimum
//    delivers her at 8. The WEAR-BLIND bot (solves ignoring wear)
//    loses L11 'derailed' — the blind optimum brakes three times
//    on 5 wear and the last pull is denied 'worn'. The
//    BRAKE-WASTEFUL bot (brakes whenever legal, else solver move)
//    loses L4, L10 and L11. The blind optima sit below the real
//    pars on L10/L11, so the systems bind the optimum — M4 fixed
//    the solver relaxation (the M1 blind checks re-solved the real
//    problem: the relaxed board's carts never reached the search
//    state's carts).
import {
  LEVELS, createRun, act, solve, solveFrom, legalActions, cloneRun, mulberry32,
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

// --- M4 depth gates: one-strategy play must fail -------------------------------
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

// Blind-bot replay: solve under a relaxed rule set, then play that
// plan through the REAL sim (a denied act is a free no-op — the plan
// just keeps going), then wait the run out. A blind plan that
// survives contact with the real rules wins; one that leans on the
// relaxed rule loses on it.
function replayBlind(board, opts) {
  const sol = solve(board, opts);
  if (!sol) return { sol: null, run: null };
  const run = createRun(board);
  for (const m of sol.path) {
    if (run.phase !== 'playing') break;
    act(run, m.tool, m.x, m.y);
  }
  let guard = 0;
  while (run.phase === 'playing' && guard++ < 100) act(run, 'wait');
  return { sol, run };
}

// Brake-wasteful bot: brake whenever a brake is legal, else play the
// solver's next move. When no winning path remains from the wasted
// state (solveFrom returns null) the run is doomed — wait it out to
// the real loss.
function wastefulBot(board) {
  const run = createRun(board);
  let guard = 0;
  while (run.phase === 'playing' && guard++ < 100) {
    const legal = legalActions(board, run);
    const brake = legal.find((a) => a.tool === 'brake');
    if (brake) { act(run, brake.tool, brake.x, brake.y); continue; }
    const sol = solveFrom(run);
    if (!sol || !sol.path.length) {
      while (run.phase === 'playing' && guard++ < 100) act(run, 'wait');
      break;
    }
    if (!act(run, sol.path[0].tool, sol.path[0].x, sol.path[0].y)) break;
  }
  return run;
}
{
  // Deadline-blind: the blind optimum on L10 is 17 turns but copper
  // owes turn 7 and the blind plan delivers her at 8 — 'late'.
  const l10 = replayBlind(LEVELS[9], { ignoreDeadlines: true });
  check('L10 deadline-blind optimum sits below the real par (17 < 18)',
    !!l10.sol && l10.sol.actions === 17, l10.sol ? `at ${l10.sol.actions}` : 'NULL');
  check('L10 deadline-blind bot loses late (copper owes turn 7)',
    !!l10.run && l10.run.phase === 'lost' && l10.run.failReason === 'late',
    l10.run ? `${l10.run.phase}/${l10.run.failReason}@${l10.run.turn}` : 'NULL');
  // Wear-blind: the blind optimum on L11 is 18 turns but the iron
  // cart has 5 wear and the plan needs three heavy pulls (6) — the
  // last brake is denied 'worn' and she derails at the points.
  const l11 = replayBlind(LEVELS[10], { ignoreWear: true });
  check('L11 wear-blind optimum sits below the real par (18 < 19)',
    !!l11.sol && l11.sol.actions === 18, l11.sol ? `at ${l11.sol.actions}` : 'NULL');
  check('L11 wear-blind bot derails (three heavy pulls on 5 wear)',
    !!l11.run && l11.run.phase === 'lost' && l11.run.failReason === 'derailed',
    l11.run ? `${l11.run.phase}/${l11.run.failReason}@${l11.run.turn}` : 'NULL');
  // Brake-wasteful: braking at every legal window spends the wear
  // the late grades need.
  for (const id of [4, 10, 11]) {
    const w = wastefulBot(LEVELS[id - 1]);
    check(`L${id} brake-wasteful bot loses`, w.phase === 'lost',
      `${w.phase}/${w.failReason}@${w.turn}`);
  }
}

console.log(failed ? `\nbot: ${failed} FAILED` : '\nbot: all gates passed');
process.exit(failed ? 1 : 0);
