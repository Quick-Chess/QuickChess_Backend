# Bot strength

How strong each bot level plays (GitHub issue #93). The table lives in `src/engine/strength.ts` (`BOT_LEVELS`); this page explains it.

## The levels

About 300 Elo apart, from 600 to 2400, on Stockfish's `UCI_Elo` scale (#148). **Measured (#148):** every level is within 75 Elo of its ≈Elo (runs 1–3, see [Calibration](#calibration)), so the ≈Elo shown to players is the target: 600, 900, … 2400.

| Level | Name         | ≈Elo | Engine setting                                    | Think time            |
| ----: | ------------ | ---: | ------------------------------------------------- | --------------------- |
|     1 | Beginner     |  600 | `UCI_Elo` 1320, 35% of moves a random legal move  | 150 ms                |
|     2 | Novice       |  900 | `UCI_Elo` 1320, 15% of moves a random legal move  | 150 ms                |
|     3 | Casual       | 1200 | `UCI_Elo` 1320, 2.5% of moves a random legal move | 150 ms                |
|     4 | Intermediate | 1500 | `UCI_LimitStrength` + `UCI_Elo` 1500              | 300 ms                |
|     5 | Club         | 1800 | `UCI_Elo` 1840 (Vera's style costs about 40)      | 400 ms                |
|     6 | Advanced     | 2100 | `UCI_Elo` 2100                                    | 600 ms                |
|     7 | Expert       | 2400 | `UCI_Elo` 2400                                    | 800 ms                |
|     8 | Maximum      |    — | full strength                                     | `BOT_MAX_MOVETIME_MS` |

**Deliberate mistakes** (levels 1–3, `mistakeChance`): Stockfish's `UCI_Elo` starts at 1320, and even its weakest `Skill Level` with a depth limit measured about 1080. So levels 1–3 play at `UCI_Elo` 1320 and, by chance, play a random legal move instead of the engine's (`deliberateMistake` in `src/engine/style.ts`). The draw is seeded by the game and the position, like the style. A scripted engine (the fake, in the tests and the end-to-end tests) is never swapped for a mistake, so their scripted lines play as written. A level's think time never exceeds `BOT_MAX_MOVETIME_MS`. The Elo shown to players is always labelled approximate (≈).

**Custom strength:** any whole `elo` within the range the engine reports in its handshake (Stockfish 17: 1320–3190), with a think time (`thinkMs`) from 200 ms to `BOT_MAX_MOVETIME_MS` (default 1000 ms, or the maximum if lower). Values outside these ranges are refused with `EngineRequestError`, naming the field and its range. The API (#62) turns that into a 400, and `GET /bots` gives the frontend the ranges.

## Characters

GitHub issue #141, `src/engine/characters.ts`: each level is a named opponent with a playing style, and the custom strength is the "Custom" entry. **Draft names and texts, agreed with the product owner in the pull request.** Our own originals: no real people and no other product's characters.

| Level | Character | Style      | Tolerance | ≈Elo (measured)   |
| ----: | --------- | ---------- | --------: | ----------------- |
|     1 | Pip       | aggressive |     60 cp | 613 ± 69 (run 3)  |
|     2 | Bramble   | solid      |     50 cp | 951 ± 51 (run 3)  |
|     3 | Juno      | tactical   |     40 cp | 1212 ± 32 (run 3) |
|     4 | Ferris    | positional |     30 cp | 1454 ± 30 (run 2) |
|     5 | Vera      | aggressive |     20 cp | 1769 ± 29 (run 2) |
|     6 | Atlas     | solid      |     15 cp | 2094 ± 29 (run 2) |
|     7 | Orion     | balanced   |         — | 2397 ± 28 (run 1) |
|     8 | Zenith    | balanced   |         — | full strength     |
|     — | Custom    | balanced   |         — | the chosen Elo    |

**How a style plays** (`src/engine/style.ts`): a character with a tolerance asks the engine for 4 lines (MultiPV) within the same think time. The engine's own choice is the anchor: at levels 1–6 it already carries the level's deliberate mistakes. Among the lines whose score is within the tolerance of the anchor (above or below), the style weighs each move and one is drawn:

- **aggressive:** checks, captures, pawns marching on the enemy king;
- **solid:** even trades and castling; pawn storms less;
- **tactical:** forcing moves, checks first, then captures;
- **positional:** quiet moves (no capture, no check);
- **balanced:** always the anchor.

The anchor weighs 1.5 times an equally-styled alternative, so the engine's choice stays the most likely. Mates are never touched: a mating or mated anchor is played as it is, and a mate line is never chosen instead. The draw is seeded by the game and the position, so the same position in the same game always gives the same move (testable), while different games vary. Levels 7–8 and the custom strength always play the engine's choice: their style is only a label.

The style changes how a character plays, not how well: alternatives may be a little better or a little worse than the anchor. The calibration (#148) is run with the styles on, so the measured ≈Elo is each character's real strength.

## Per move

- **Clock budget** (#61): the think time is `min(level or custom think time, time left / 30 + 0.8 × increment)`, never below 50 ms and never above `BOT_MAX_MOVETIME_MS`. A bot short on time plays faster rather than losing on time.
- **Human pace:** the bot's move is shown no sooner than 400 ms after the player's move. Fast searches wait the difference, counted on the bot's clock, because instant replies feel broken. In time trouble the wait is at most time left / 30 (#61), so the pace never makes the bot lose on time.

## Calibration

GitHub issue #148.

### Run 1: the starting table (29 Dec 2026)

[Run 52493421430](https://github.com/Quick-Chess/QuickChess_Backend/actions/runs/52493421430): Stockfish 19, 500 games per pairing at 60+0.6, no losses on time.

| Pairing  | W / D / L      | Score | Elo difference |
| -------- | -------------- | ----: | -------------- |
| L1-L2    | 67 / 24 / 409  | 15.8% | −291 ± 40      |
| L2-L3    | 60 / 18 / 422  | 13.8% | −318 ± 43      |
| L3-A1320 | 443 / 9 / 48   | 89.5% | +372 ± 49      |
| L4-A1350 | 242 / 6 / 252  | 49.0% | −7 ± 30        |
| L5-A1650 | 206 / 26 / 268 | 43.8% | −43 ± 30       |
| L6-A2000 | 223 / 43 / 234 | 48.9% | −8 ± 29        |
| L7-A2400 | 206 / 83 / 211 | 49.5% | −3 ± 28        |

| Level | Shown then | Measured  | Setting then                     |
| ----: | ---------: | --------- | -------------------------------- |
|     1 |        400 | 1083 ± 77 | `Skill Level` 0, depth 1, 50 ms  |
|     2 |        700 | 1374 ± 65 | `Skill Level` 2, depth 2, 100 ms |
|     3 |       1000 | 1692 ± 49 | `Skill Level` 5, depth 4, 150 ms |
|     4 |       1350 | 1343 ± 30 | `UCI_Elo` 1350                   |
|     5 |       1650 | 1607 ± 30 | `UCI_Elo` 1650                   |
|     6 |       2000 | 1992 ± 29 | `UCI_Elo` 2000                   |
|     7 |       2400 | 2397 ± 28 | `UCI_Elo` 2400                   |

What it showed:

- **Levels 4–7 play at their `UCI_Elo`.** The styles barely change the strength; Vera's aggressive style costs about 40 (level 5).
- **Levels 1–3 were far too strong and out of order:** level 3 beat levels 4 and 5. `Skill Level` with a depth limit can't go below about 1080.

So the levels were retuned to the 600–2400 ladder above (decided with the maintainer, 29 Dec 2026), with deliberate mistakes for levels 1–3.

### Run 2: the retuned levels (29 Dec 2026)

[Run 52519980081](https://github.com/Quick-Chess/QuickChess_Backend/actions/runs/52519980081): levels 1–6 with the new settings, mistake chances 25% / 12% / 4% for levels 1–3; 500 games per pairing, no losses on time.

| Pairing  | W / D / L      | Score | Elo difference |
| -------- | -------------- | ----: | -------------- |
| L1-L2    | 100 / 5 / 395  | 20.5% | −235 ± 38      |
| L2-L3    | 124 / 4 / 372  | 25.2% | −189 ± 35      |
| L3-A1320 | 142 / 0 / 358  | 28.4% | −161 ± 34      |
| L4-A1500 | 212 / 10 / 278 | 43.4% | −46 ± 30       |
| L5-A1800 | 205 / 45 / 250 | 45.5% | −31 ± 29       |
| L6-A2100 | 221 / 50 / 229 | 49.2% | −6 ± 29        |

Levels 4–6 measured 1454 ± 30, 1769 ± 29 and 2094 ± 29: within 50 of 1500 / 1800 / 2100. Levels 1–3 measured 735 / 970 / 1159, too close together, so their mistake chances became 35% / 15% / 2.5%.

### Run 3: levels 1–3 again (29 Dec 2026)

[Run 52548819771](https://github.com/Quick-Chess/QuickChess_Backend/actions/runs/52548819771): mistake chances 35% / 15% / 2.5%; 500 games per pairing, no losses on time.

| Pairing  | W / D / L     | Score | Elo difference |
| -------- | ------------- | ----: | -------------- |
| L1-L2    | 61 / 3 / 436  | 12.5% | −338 ± 46      |
| L2-L3    | 90 / 2 / 408  | 18.2% | −261 ± 40      |
| L3-A1320 | 171 / 8 / 321 | 35.0% | −108 ± 32      |

Levels 1–3 measured **613 ± 69, 951 ± 51 and 1212 ± 32**. With runs 1 and 2, every level is within 75 of its ≈Elo, in order and about 240–340 apart, so the shown ≈Elo stays 600 → 2400.

**Re-run the calibration whenever the pinned Stockfish version changes (#63).** Each saved game records its engine version (#60), so strength changes can be traced.

### How it is measured

- **Where:** the **Bot calibration** workflow (`.github/workflows/bot-calibration.yml`), run by hand: Actions → Bot calibration → Run workflow. It runs on GitHub's runners, never on the production server, whose CPU the live bot games need.
- **Who plays:** each level plays exactly as on the server. `scripts/calibration/character-uci.ts` is a UCI engine that wraps the pinned Stockfish. It uses the level's settings, the clock budget (#61), the deliberate mistakes and the character's style (#141): MultiPV, then `chooseBotMove`, the server's own move choice. So the measured Elo is the character's real strength. The human pace (the 400 ms wait) is left out: it changes when a move is shown, not which move.
- **Against whom:**
  - Levels 4–7 play Stockfish with `UCI_LimitStrength` at a known `UCI_Elo` (the **anchor**).
  - Levels 1–3 sit below Stockfish's lowest `UCI_Elo` (1320), so they are measured in a chain: 3 against the 1320 anchor, 2 against 3, and 1 against 2. Their error bars are wider, because the errors add up along the chain.
- **Default run:**
  - pairings `L7-A2400, L6-A2100, L5-A1800, L4-A1500, L3-A1320, L2-L3, L1-L2`;
  - **500 games per pairing**, in pairs with colours swapped (`-repeat`);
  - each pairing split over 2 jobs that run at the same time, so no job nears GitHub's 6-hour limit;
  - 4 games at once per job (4-core runner);
  - time control **60+0.6** for both sides, the one at which Stockfish's `UCI_Elo` is calibrated (its `UCI_Elo` ratings are tied to the CCRL 40/4 list, not to a human rating list). At 60+0.6 the bots' clock budget always leaves them their level's think time.
- **Opening book:** `8moves_v3.pgn` from `official-stockfish/books` (balanced openings), at a pinned commit, played in random order with a different seed for each job.
- **Adjudication:**
  - a draw after move 40 when both sides' scores stay within 10 cp for 8 moves;
  - a loss when both sides agree on a score of 1000 cp or more for 3 moves;
  - a draw at 200 moves.
- **Downloads**, each refused unless its SHA-256 matches:
  - Stockfish through `scripts/install-stockfish.sh`, as on the server;
  - fastchess v1.8.3-alpha (Linux x86-64);
  - the opening book.
- **The report** (`scripts/calibration/summarize.ts` → the run's summary page and the `calibration-report` artifact), with the games kept as PGN artifacts for 90 days:
  - for each pairing: games, wins / draws / losses, the losses on time (they should stay near 0), the score, and the Elo difference ± its 95% margin;
  - for each level: its Elo (the anchor's Elo plus the difference, through the chain for levels 1–3) ± its margin.

A pairing whose score is 0% or 100% gives no estimate. Re-run it against a closer anchor, which you can set in the workflow's `pairings` input, e.g. `L4-A1500`. Several pairings for the same level are averaged, weighted by their precision.

**By hand** (any machine with Stockfish and fastchess):

```sh
STOCKFISH_PATH=/path/to/stockfish npx tsx scripts/calibration/character-uci.ts --level 4   # one level as a UCI engine
npx tsx scripts/calibration/summarize.ts <folder>   # <folder>/<pairing>/*.pgn → the report
```
