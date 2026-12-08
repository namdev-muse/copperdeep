# Copperdeep

A 3D minecart-switching puzzle built with Three.js. One deep copper mine, timber shoring, brass rails, and ore carts rolling down the grades. Throw the points, brake the carts on the downhill runs, and route every load to its correct smelter before the shift ends — without wearing the brakes out. Reading the mine is the skill.

**Status: v0.4.0 — M4 depth systems** (12 levels, solver pars 7, 10, 10, 11, 12, 13, 14, 15, 16, 18, 19, 21, budgets par+3; ranks S ≤ par+1 / A ≤ par+4. Momentum + brake wear and the smelter order schedule are LIVE in the UI — unlocked MOMENTUM / ORDERS chips, an order board that counts turns left and marks tight deadlines urgent, and a brakes gauge that marks a cart WORN when she cannot pay another pull. Local play: `npm run serve` (port 8961), then open the printed URL.

![Copperdeep menu — the demo mine at work behind the panels](docs/screenshots/menu-1280x720.png)

![Copperdeep gameplay — the copper cart rolling to her smelter](docs/screenshots/gameplay-1280x720.png)

12 hand-crafted levels with solver-certified pars, a live animated menu (a demo mine replays the solver route behind the panels), full feedback bundles for every event (switch throw / brake screech / shunt thunk / wait / delivery / named denials / derail / overshoot / wrong smelter / crash / late / clear bell / fail / restart — switch levers swing, cart lanterns brighten at speed, smelter mouths flare and an ore pile grows as carts deliver, grade diamonds pulse amber), Web Audio SFX + generative music that lifts as carts deliver, particles / trauma shake / hit-stop, per-level best scores with S/A/B clear ranks, accessibility toggles, and bot-verified sim rules. **Depth systems (LIVE since M4):** carts gain speed on downhill grades — brake them the turn after they roll onto a grade; brakes wear per use (heavy loads wear two) and are serviced only at the depot; every cart sails on a deadline and owes one smelter. The systems interact: brake wear changes which carts can be stopped when, deadlines change which cart gets the switch when. One-strategy play fails late levels — a deadline-blind plan loses L10 late (copper owes turn 7), a wear-blind plan derails L11 (three heavy pulls on 5 wear), and braking at every window derails L4, L10 and L11.

## How to play

- **One action per turn.** Pick a tool — **SWITCH** throws a set of points to the other exit, **BRAKE** slows a cart at speed, **SHUNT** holds one cart on its siding for a tick — then click a cell, or move the cursor with arrow keys / WASD and press Enter. Clicking a picked tool again acts at the cursor. **WAIT** spends the turn. After your action, the mine advances one deterministic tick: every cart rolls one cell (two at speed). Discrete taps only, never holds.
- **Deliver every cart** — each cart owes one smelter (copper, iron or tin) by her deadline — inside the turn budget. A cart at speed 2 runs off the points at a switch, derails on a bend, or overshoots her smelter. Carts gain speed on downhill grades (marked amber); brake them the turn after they roll onto a grade. Brakes wear per use (heavy loads wear two) and are serviced only at the depot. Two carts on one cell collide. Win is checked before the budget fail, so delivering the last cart on the last turn still wins.
- Denied actions cost nothing and always name the reason ("No points there to throw", "She is already slow — a brake only bites at speed", "The brakes are worn out — service them at the depot"). There is **no suggested switch**: reading the mine is the skill. Restart is instant with fresh carts — failure is cheap.
- Score: 1000 for clearing + 300 per cart delivered + 50 per turn spare. Best score and rank (S within 1 turn of par · A within 4 · B any other clear) are saved per level; clearing unlocks the next.
- **Momentum:** a cart on a grade gains speed — brake her before the points, the bend, or the smelter. **Orders:** each cart carries a deadline in turns and owes one smelter — the wrong smelter or a late delivery loses her. The brakes gauge and the order board are the clock.

## Levels (12)

| # | Level | Size | Carts | Par turns | Budget (turns) | Identity |
|---|-------|------|-------|-----------|----------------|----------|
| 1 | First Seam | 11×7 | 1 | 7 | 10 | Teaching level — one cart, two switches, four grades: throw + brake + deliver; brakes hold exactly four pulls |
| 2 | The Long Drop | 12×8 | 1 | 10 | 13 | Heavy load, long drop, brake wear, depot service, two switches, a grade under the depot |
| 3 | Three Carts | 14×8 | 3 | 10 | 13 | Three carts, one shared switch, staggered deadlines — the shunt staggers two brake windows |
| 4 | The Convoy | 14×7 | 2 | 11 | 14 | Iron leads, copper follows on one lane — brake the follower before she rear-ends the leader; the shared switch flips between them |
| 5 | Twin Seams | 14×8 | 2 | 12 | 15 | Two parallel lanes, one pair of hands — copper short north, tin long north; both carts sometimes need the same turn |
| 6 | Three Smelters | 14×7 | 3 | 13 | 16 | Three carts, three smelters, two points to dance — copper north, tin north, iron east past the depot |
| 7 | The Full Shift | 14×7 | 3 | 14 | 17 | Everything at once — copper climbs and drops east, tin takes the long lane, iron runs past the depot; three deadlines |
| 8 | The Junction | 14×8 | 3 | 15 | 18 | Three lanes, three deadlines — copper, tin and iron on parallel lanes; the tight deadline goes first |
| 9 | Iron Haul | 14×8 | 1 | 16 | 19 | A heavy load on a long haul — two points standing wrong, a depot for the last climb |
| 10 | Deep Cut | 14×7 | 2 | 18 | 21 | Copper short north; tin runs east, climbs the far shaft and comes back west along the high lane — copper owes turn 7, so she goes first |
| 11 | The Long Switchback | 14×8 | 1 | 19 | 22 | The longest haul — four grades, one depot, and the depot is not a luxury: at 5 wear the brakes give out before the last grade without it |
| 12 | The Switchback | 14×8 | 1 | 21 | 24 | One cart, one long way round — east, north, west, north; three grades, every one must be braked |

Par is pinned to the cart lanes and the brake windows, so the difficulty curve is in systems, not par: the twelve-level arc ramps 7→21 with solver par strictly increasing from L3 on, while brake wear, depot service, heavy loads and tight deadlines compound. L1 teaches; L2 opens the second arc with a long drop and a grade under the depot; L3 is three carts sharing one switch, where the shunt is load-bearing. L4–L8 add shared-switch timing, parallel-lane action economy and three-cart switch dances; L9–L12 are long-haul switchbacks where the depot and the brake gauge decide the run. M4 turned the seeds live: copper owes 7 turns on L10 (a deadline-blind plan delivers her at 8 and loses her late), the L11 iron cart carries 5 wear for three heavy pulls so the depot service is the run, and L12 grew a third grade and a longer east leg for the longest haul.

## Design rules

- **One verb: route the ore.** Discrete taps only, never holds — so tap-only playtest tooling can genuinely play it.
- **No oracle:** no suggested switch, no preview of uncommitted moves, no next-step hint. The HUD shows state only (turns, brakes gauge, order board, cursor readout). Feedback shows where things *are* (carts rolling, switches thrown, brakes wearing, orders due), never where to act.
- **Every denied act names its reason** (no points / no cart / already slow / brakes worn / already delivered / off the workings) — never silence.
- Budgets sit at solver par + 3, so flailing spends the turns before luck can deliver every cart (random-act bot: 0/200 per level, 0/1000 on a wider probe; greedy delivering, spam and pass bots lose everywhere).
- **Depth systems LIVE (M4):** momentum + brake wear and the smelter order schedule are sim-complete and unit-tested (a heavy cart with wear 3 cannot brake twice — the second brake is denied `worn`; a cart undelivered at her deadline loses `late`; the L3 shunt staggers two brake windows that would otherwise collide on one turn). Switch-only / brake-only / shunt-only solvers fail every level. The blind bots prove the systems bind: the deadline-blind optimum on L10 is 17 turns against a real par of 18 and its replay loses `late`; the wear-blind optimum on L11 is 18 against a real par of 19 and its replay derails; a brake-wasteful bot loses L4, L10 and L11. (M4 also fixed the solver's blind relaxations: they used to relax only the board's cart defs while the search state's carts kept the real deadlines/wear, so the M1 blind checks re-solved the real problem.) The solver's lower bound is track-distance aware: only carts that can reach their smelter within the remaining turns count toward the bound.

## Tech

- Three.js **0.160.0** pinned via jsdelivr import map (`three` + `three/addons/`), no build step, static files.
- `physics.js` is a pure, deterministic simulation core (grid mine, track/switch/curve rules, grade momentum, brake wear + depot service, smelter order deadlines, named denials, exact IDA* solver over switch states + cart positions + speed + wear + deadlines — no DOM/Three.js, no randomness). `game.js` is the presentation layer (rendering, input, audio, feel, screen stack).
- ACES tone mapping, shadow-casting lantern key light, procedural canvas rock/floor textures, brass rails with timber sleepers, switch levers that swing between exits, timber ore carts with ore loads and speed-bright lanterns, brick smelters whose mouths flare as carts deliver, depot service platforms, grade diamonds pulsing amber, a mine backdrop with timber shoring frames, hanging lanterns, teal groundwater pools and a far tunnel glow. Custom foreman's-ledger UI kit (dark timber panels, brass rivets, stencilled labels) — no generic defaults, no neon.
- Web Audio synth SFX + generative music that lifts as carts deliver. Accessibility toggles: shake %, reduce flashing, text size, high contrast.

## Tests

```sh
npm test              # smoke + bot gates
npm run smoke         # sim rules (track/switch/curve/grades/wear/depot/denials/win/fail/score/rank/save,
                      # par certification, seeded momentum + schedule rules, one-strategy gate)
npm run bot           # anti-slop gates: solver clears all 12 levels at par;
                      # greedy/spam/pass bots lose; random-act 0/200 per level (0/1000 probed);
                      # switch-only / brake-only / shunt-only solvers fail;
                      # M4 depth gates: deadline-blind bot loses L10 late, wear-blind
                      # bot derails L11, brake-wasteful bot loses L4/L10/L11
npm run render-check  # headless browser: menu over live demo, real keyboard/click acts,
                      # named denials, unlocked momentum/orders chips, canvas-only
                      # pointer acts, autopilot clear, deep links, a11y
npm run m4-probe      # M4 targeted probe: real mouse clicks on tool buttons spend
                      # no turn and show no denial; order urgency + worn brakes
npm run tail-check    # short deep-link / a11y / portrait / HUD-overflow tail of render-check
                      # (split out: the full render-check's long swiftshader session kept
                      # getting killed externally; the tail proves in ~5 min what it covers)
npm run screenshots   # size sweep 1280x720 / 2560x1080 / 1080x2340 + levels 2/3 + late-game
                      # levels 10/11/12 + fail states (derailed, late)
```

## License

MIT — see [LICENSE](LICENSE).
