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

`scripts/load/bot-load.ts` plays two phases of real games against a server:

1. **Baseline:** 4 games between throwaway accounts, a move every 1.5 s each.
2. **Loaded:** the same, plus 3 games against the computer at level 8 (the pool full).

It reports the human move round trip (sent → the server's new state) as p50, p95 and p99 for
each phase, and the computer's answer time.

**Target:** the p95 human move round trip rises by **under 50 ms** with the bot games running.

Run it against a **production-like instance**: the same EC2 type, its own database and
`BOT_GAMES_ENABLED=true`. Never run it against production, because it signs up accounts and
plays real games.

```bash
npx tsx scripts/load/bot-load.ts --api http://<host>:3000 --origin <an ALLOWED_ORIGINS entry> --out results.json
# meanwhile, on that server:
top -b -d 5 | grep -E 'node|stockfish'
```

Options: `--human-games`, `--bot-games`, `--bot-level`, `--seconds` (each phase, default 120),
`--move-every-ms`, `--target-ms`. The command exits with 0 when the target is met, 1 when not.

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
