# Performance and load testing

[← Back to the README](../README.md)

How many players, games and bot games one QuickChess server can handle, and what breaks first
(GitHub issues #256, #257, #258). The whole server is one Node process with the live games in
its memory, so that process's limit is the app's limit. The caps (`MAX_LIVE_GAMES`,
`MAX_BOT_GAMES`, `BOT_ENGINE_POOL_SIZE`, `MAX_SPECTATORS_PER_GAME`) are set from these runs.

The tool is [k6](https://grafana.com/docs/k6/): scripts in TypeScript under `load-tests/`,
virtual users that sign in, open the game WebSocket and play, and pass/fail thresholds.

## Words used here

- **Virtual user (VU):** one simulated player (or pair of players) running a script in a loop.
- **p50 / p95 / p99:** half, 95 % and 99 % of the measurements were at or below this. p95 is
  what most players feel on a bad moment; the average hides it.
- **Threshold:** a pass/fail rule, e.g. `move_round_trip p(95)<150`. A failed threshold stops
  the run (after its first minute) unless `ABORT_ON_FAIL=false`, so a run never pushes the server
  further than needed.
- **Profile:** the shape of the load over time (below).

## Scenarios

| #   | File (`load-tests/scenarios/`) | What each virtual user does                                                          | Default target | Measures                                      |
| --- | ------------------------------ | ------------------------------------------------------------------------------------ | -------------- | --------------------------------------------- |
| A   | `human-games.ts`               | One private game, its two accounts playing both sides, a move every 2–10 s, 60 moves | 10 games       | `move_round_trip`, `move_delivered`           |
| B   | `bot-games.ts`                 | One private game against the computer (levels from `LEVELS`, default 1–8), 30 moves  | 3 games        | `bot_answer` (tag `level`), `move_round_trip` |
| C   | `spectators.ts`                | One host plays a public game; everyone else watches it                               | 50 spectators  | the players' round trip as the audience grows |
| D   | `matchmaking.ts`               | Presses Play, waits for another VU, the game ends at once                            | 20 players     | `pair_time`                                   |
| E   | `sign-in-burst.ts`             | Signs in a random load-test account (an arrival rate, not users)                     | 5 per second   | `sign_in_time`, clean 429s                    |
| F   | `reconnect-storm.ts`           | Starts a game; at one moment every connection closes and reopens                     | 50 games       | `reconnect_time`                              |
| G   | `soak.ts`                      | A + B + C together for `SOAK_MINUTES` (90)                                           | 10 + 3 + 20    | growth over time: memory, timers, maps        |

Moves are random legal moves (chess.js), so each game is real traffic: one message per move,
the new state to everyone in the game. Every VU first clears a game its accounts may have left
behind (a run stopped mid-game): a waiting one is cancelled, one being played resigned.

### Metrics

| Metric              | Meaning                                                                  |
| ------------------- | ------------------------------------------------------------------------ |
| `move_round_trip`   | A move sent → the mover's new `game_state`                               |
| `move_delivered`    | A move sent → the opponent's new `game_state`                            |
| `bot_answer`        | Our move confirmed → the bot's move arrived (think time + any queue)     |
| `pair_time`         | Play pressed → the game started                                          |
| `ws_connect`        | A connection opened → `authenticated`                                    |
| `reconnect_time`    | Scenario F: a new connection → its `game_state`                          |
| `sign_in_time`      | One sign-in request (password hashing + database)                        |
| `spectator_updates` | `game_state` messages spectators received                                |
| `games_played`      | Games played to the end (tag `kind`)                                     |
| `refused`           | Refused on purpose by a limit (tag `reason`): 429, a full cap. Expected  |
| `failed_actions`    | Steps that failed (tag `action`). The rule for every scenario: under 1 % |
| `app_errors`        | `error` messages from the server (tag `code`)                            |

### Thresholds

Every scenario: `failed_actions` under 1 %. And:

| Scenario | Threshold                                                     |
| -------- | ------------------------------------------------------------- |
| A, C, G  | `move_round_trip` p95 < 150 ms, `move_delivered` p95 < 200 ms |
| B, G     | `move_round_trip` p95 < 150 ms, `bot_answer` p95 < 3 s        |
| D        | `pair_time` p95 < 2 s                                         |
| E        | `sign_in_time` p95 < 1 s                                      |
| F        | `reconnect_time` p95 < 2 s                                    |

## Profiles

Set with `PROFILE` (default `smoke`). `TARGET` changes the scenario's default target.

| Profile  | Shape                                                                        | Settings                              |
| -------- | ---------------------------------------------------------------------------- | ------------------------------------- |
| `smoke`  | 1 user for 30 s, short quick games: does the scenario work at all?           |                                       |
| `load`   | Ramp to `TARGET` in 2 min, hold `HOLD_MINUTES` (15), ramp down               | `TARGET`, `HOLD_MINUTES`              |
| `stress` | `STEP` more users every `STEP_MINUTES` (2) up to `MAX`: where does it break? | `STEP` (target/2), `MAX` (4 × target) |
| `spike`  | 0 → `TARGET` in 10 s, hold 2 min, back to 0                                  | `TARGET`                              |
| `soak`   | Ramp to `TARGET` over 5 min, hold `SOAK_MINUTES` (90)                        | `TARGET`, `SOAK_MINUTES`              |

Scenario F always starts all its games at once (`TARGET` games over `SPREAD_SECONDS`, the storm at
`STORM_AFTER_SECONDS`); scenario G is always a soak (`HUMAN_GAMES`, `BOT_GAMES`, `SPECTATORS`).
Other settings: `THINK_MIN_MS`, `THINK_MAX_MS`, `PLIES` (moves per game), `LEVELS` (B, G),
`SEED` (repeat the same moves), `ABORT_ON_FAIL=false`. All are listed in
`load-tests/k6/config.ts`.

## The load-test accounts

Every VU owns **two accounts**, so a test with N users at its peak needs **2 × N + 1 accounts**
(scenario C: one more user for the host). The last account (`loadtest-<LOADTEST_COUNT>`) is never
played with: [the live dashboard](#the-live-dashboard) signs in with it. They are `loadtest-001`, `loadtest-002`, …, all with
one password. Each account may have one game at a time, and a sign-in ends the account's other
sessions, so **never run two load tests at once** (the workflow allows one at a time).

The maintainer creates them, once, with the normal sign-up. Raise `RATE_LIMIT_SIGN_UP` on the
server first (sign-up is limited to 5 an hour per address), then:

```bash
LOADTEST_PASSWORD='<the password>' npx tsx scripts/load/create-accounts.ts \
  --api https://<api> --origin https://<a CORS_ORIGINS entry> --count 200
```

> **Not on production for now:** since #18 a new account must enter a code sent to its email. The
> script doesn't do that, so the accounts it creates can't sign in, and the codes go to
> `@example.com` addresses, which bounce. Load-test accounts created before
> #18 are deleted with the others when #18 is deployed.

It prints only the usernames. Accounts already there are skipped, so it can be run again with a
larger `--count`. Their games are saved like any other: delete the accounts before copying this
database to the launch server.

## Running a test

**Every run against a shared server needs the maintainer's OK first.**

### On the server, during the test window

- `RATE_LIMIT_SIGN_IN`: k6 signs in from one address. With 2 × N accounts, set it above that
  (or the run waits on 429s); keep it for scenario E to check the limit itself.
- The caps you are testing: `MAX_LIVE_GAMES`, `MAX_BOT_GAMES`, `BOT_ENGINE_POOL_SIZE`,
  `MAX_SPECTATORS_PER_GAME`. A cap reached is counted in `refused`, not as a failure.
- `WS_MAX_CONNECTIONS_PER_PLAYER` is per account; the scripts open one connection per account.
- Restore the values afterwards. Watch the server meanwhile: `pm2 monit`, or
  `top -b -d 5 | grep -E 'node|stockfish'`.

### From GitHub Actions

Actions → **Load test** → Run workflow: scenario, profile, and optionally `target`, `max` and more
settings (`STEP=5 HOLD_MINUTES=10`). It needs, in the repository settings:

- the secret `LOADTEST_PASSWORD`;
- the variables `LOADTEST_BASE_URL` (the API, where `/health` answers), `LOADTEST_ORIGIN` (an
  origin in `CORS_ORIGINS`) and `LOADTEST_COUNT` (how many accounts exist).

The report is in the run's summary and kept as an artifact for 90 days, with `dashboard.html`:
the k6 web dashboard, graphs of the whole run (see [The dashboard](#the-dashboard)). k6 is installed from its
pinned release (`K6_VERSION`, SHA-256 checked).

### From your own computer

Install k6 ([the release](https://github.com/grafana/k6/releases), v2.4.0), then, from the
repository (after `npm ci`, for chess.js):

```bash
export LOADTEST_PASSWORD='<the password>'
k6 run --env BASE_URL=https://<api> --env ORIGIN=https://<origin> --env LOADTEST_COUNT=200 \
  --env PROFILE=load --env TARGET=20 load-tests/scenarios/human-games.ts
```

The report is printed and written to `load-tests/results/summary.md` and `summary.json`
(git-ignored). Against a local server (`npm run dev`), the defaults need only
`LOADTEST_PASSWORD` and `LOADTEST_COUNT`.

### The dashboard

The k6 web dashboard (#260) draws the run over time: virtual users, request and WebSocket
times, WebSocket connections and errors.
It shows the moment the server starts to struggle, to compare with the server's own log
(`~/loadtest-monitor.log`, or the EC2 graphs) at the same time.

- **From Actions: after the run.** Download the run's artifact and open `dashboard.html` in a
  browser. Nobody can reach the runner while it runs.
- **From your own computer: live.** Add `K6_WEB_DASHBOARD=true` and open
  http://127.0.0.1:5665 while the test runs. To keep the page as well:

  ```bash
  K6_WEB_DASHBOARD=true K6_WEB_DASHBOARD_EXPORT=load-tests/results/dashboard.html \
    k6 run --env BASE_URL=https://<api> --env ORIGIN=https://<origin> --env LOADTEST_COUNT=1000 \
    --env PROFILE=stress load-tests/scenarios/human-games.ts
  ```

  Set `K6_WEB_DASHBOARD_PORT` for another port.

The graphs over time are k6's own: virtual users, HTTP request times and failures, WebSocket
connect times, messages and sessions. The scenarios' metrics (`move_round_trip`, `bot_answer`,
`pair_time`, …) are in its summary tables, with p90, p95 and p99, and in the run's report.

For every scenario metric over time and the server beside it, use [the live dashboard](#the-live-dashboard) instead.

### The live dashboard

`scripts/load/dashboard.ts` (#264) runs k6 and draws the run as it happens, at
http://127.0.0.1:5680, with the server's own numbers beside it. Nothing to install: one page,
no libraries.

```bash
export LOADTEST_PASSWORD='<the password>' K6=<path to k6> BASE_URL=https://<api> \
  ORIGIN=https://<origin> LOADTEST_COUNT=1000 PROFILE=stress
npx tsx scripts/load/dashboard.ts load-tests/scenarios/human-games.ts
```

The settings are the same as for `k6 run` (from the environment; anything after the scenario
goes to k6 as it is). `K6` defaults to `k6` on the PATH, `DASHBOARD_PORT` to 5680.

**From another device on the same Wi-Fi (#269):** add `DASHBOARD_HOST=0.0.0.0`. The script then
prints the page's address on the network (e.g. `http://192.168.1.3:5680`) to open on a laptop or
phone; the first time, Windows may ask to let Node.js through its firewall on private networks.
Anyone on that network can read the page: it only reads, with no password or sign-in cookie.
The default, `127.0.0.1`, keeps it to this computer.

- **What players feel:** p50, p95 and p99 every 5 s of each scenario metric
  (`move_round_trip`, `bot_answer`, `pair_time`, …) with the threshold's limit drawn.
- **Load and problems:** virtual users, moves and requests per second, games, failed steps,
  refusals, server error messages; tables by step, refusal reason, error code, endpoint and bot
  level.
- **The server:** every 10 s, `/insights/summary` read as the last account: CPU and memory
  (from #262; older servers show none), swap, event-loop delay, database time, connections,
  live games and the server's own request times. And this computer's CPU: near 100 % means k6
  is the bottleneck, not the server.
- **Events:** a restart, the server not answering, swap rising, CPU at 90 %, memory under
  100 MB, a threshold crossed, k6's warnings.

When k6 finishes, the page is saved with all its numbers as
`load-tests/results/live-dashboard-<scenario>-<profile>-<time>.html` (git-ignored): it opens
without the script. The script keeps serving until Ctrl+C; Ctrl+C during the run stops k6 first.

### The order of runs (issue #258)

1. **Baseline:** `smoke` for every scenario: what normal looks like with one user.
2. **Stress** each scenario until a threshold fails: which limit was hit first (CPU, memory,
   the event loop, the engine queue, the database, a cap)?
3. **Choose a target load** from the stress results, then a **load** run at it.
4. **Spike** (scenario F, and `spike` of A) and **soak** (scenario G).

Open an issue for each bottleneck found, then run again.

## Results

Record each run: the date, the commit, the server (instance type, cores, memory), the caps in
use, the p50 / p95 / p99 of each metric, the error rate, and the peak CPU and memory.

| Date | Commit | Server | Scenario / profile / users | Caps | Key metrics (p95) | Errors | Peak CPU / memory | Notes |
| ---- | ------ | ------ | -------------------------- | ---- | ----------------- | ------ | ----------------- | ----- |
| —    |        |        | _to be run (#258)_         |      |                   |        |                   |       |
