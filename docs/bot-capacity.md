# Bot capacity

[← Back to the README](../README.md)

How many games against the computer this server can run without slowing down games between
people (GitHub issue #63). Engine processes share the server's CPU cores with the game server,
so the limits come from a measurement, not a guess.

## The limits

| Variable               | Default | Chosen for production | Why                                      |
| ---------------------- | ------- | --------------------- | ---------------------------------------- |
| `BOT_ENGINE_POOL_SIZE` | 1       | _not measured yet_    | Engine processes; each uses a core       |
| `MAX_BOT_GAMES`        | 3       | _not measured yet_    | Bot games at once; one more is "busy"    |
| `BOT_MAX_MOVETIME_MS`  | 1500    | _not measured yet_    | The longest think for one move (level 8) |

Until the load test has run on the production instance type, production keeps the defaults
and bot games stay off.

## The test

The k6 load tests ([performance.md](performance.md), GitHub issue #257) replace the first
script, `scripts/load/bot-load.ts` (#63). That script stopped working when taking a seat moved
to the WebSocket (#222) and was removed. Compare two runs on a **production-like instance** (the
same EC2 type) with `BOT_GAMES_ENABLED=true`:

1. **Baseline:** scenario A alone, `load-tests/scenarios/human-games.ts` with `PROFILE=load`.
2. **Loaded:** the same games plus bot games at once: `load-tests/scenarios/soak.ts` with
   `SOAK_MINUTES=15`, `HUMAN_GAMES` as in step 1, `BOT_GAMES` = `MAX_BOT_GAMES` and
   `LEVELS=8` (the longest think).

**Target:** the p95 `move_round_trip` of the games between people rises by **under 50 ms**
with the bot games running. Scenario B on its own (`bot-games.ts`, stress) finds how many bot
games the engine pool answers in time (`bot_answer`).

**When the target isn't met,** lower `BOT_MAX_MOVETIME_MS` or `MAX_BOT_GAMES` and run it again.
The decision is to keep the current server size (#16). Record each run below.

## Results

| Date | Instance (type, cores, memory) | Pool / max games / max think | Human p95, baseline → loaded | Added | Computer answer p95 | CPU (peak) | Met? |
| ---- | ------------------------------ | ---------------------------- | ---------------------------- | ----- | ------------------- | ---------- | ---- |
| —    | _to be run (#63, EC2 step 5)_  |                              |                              |       |                     |            |      |

Hints (3 per game, #142) add engine work later: rerun the test when they land.

## When to move the engine off this server

The engine needs its own server when **any** of these holds:

- the target can't be met even with `MAX_BOT_GAMES=1`;
- players regularly see "the computer is busy";
- hints or analysis push the engine's CPU past what human games can tolerate.

The `Engine` interface (`src/engine/types.ts`) is built for that move: a remote engine
replaces the local pool without changing the game code.
