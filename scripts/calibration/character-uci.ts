/**
 * Bot strength calibration (GitHub issue #148): runs one bot level as a UCI engine on stdin and
 * stdout, for fastchess. Started by the "Bot calibration" workflow; by hand:
 *
 *   STOCKFISH_PATH=/path/to/stockfish npx tsx scripts/calibration/character-uci.ts --level 4
 *
 * Options: --level 1–7 (required), --max-movetime (BOT_MAX_MOVETIME_MS, default 1500),
 * --hash (MB, default 16, as BOT_ENGINE_HASH_MB). How it moves: character-player.ts.
 * Stdout is the UCI channel: errors go to stderr only.
 */
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import type { Engine, EngineInfo } from '../../src/engine/types.js';
// The one process the server's pool would hold (EnginePool loads the server's logger and settings).
import { spawnStockfish, UciEngine } from '../../src/engine/uci-engine.js';
import { CharacterPlayer } from './character-player.js';

const { values } = parseArgs({
  options: {
    level: { type: 'string' },
    'max-movetime': { type: 'string', default: '1500' },
    hash: { type: 'string', default: '16' },
  },
});

const stockfishPath = process.env.STOCKFISH_PATH;
if (!stockfishPath) {
  process.stderr.write('character-uci: set STOCKFISH_PATH to the Stockfish binary\n');
  process.exit(2);
}

const stockfish = new UciEngine(spawnStockfish(stockfishPath), {
  hashMb: Number(values.hash),
  // Normal priority: fastchess gives both sides the same CPU (#155 explains the low default).
  lowPriority: false,
});
let started: Promise<EngineInfo> | undefined;
const engine: Pick<Engine, 'bestMove' | 'warmUp'> & { stop(): Promise<void> } = {
  warmUp: () => (started ??= stockfish.start()),
  bestMove: async (request) => {
    await engine.warmUp();
    // The think time is already within the level's and the clock's limits (searchLimitsFor).
    return stockfish.run(request, request.movetimeMs, 0);
  },
  stop: () => stockfish.quit(),
};

let player: CharacterPlayer;
try {
  player = new CharacterPlayer({
    level: Number(values.level),
    engine,
    maxMovetimeMs: Number(values['max-movetime']),
    seedPrefix: String(process.pid),
  });
} catch (error) {
  process.stderr.write(`character-uci: ${(error as Error).message}\n`);
  process.exit(2);
}

// One command at a time, in order: a `position` never overtakes the `go` before it.
let queue = Promise.resolve();
const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  queue = queue.then(async () => {
    try {
      const answers = await player.handle(line);
      if (answers.length > 0) process.stdout.write(`${answers.join('\n')}\n`);
    } catch (error) {
      // A failed search would lose the game on time: say why, then stop (fastchess -recover).
      process.stderr.write(`character-uci: ${(error as Error).message}\n`);
      await engine.stop();
      process.exit(1);
    }
    if (player.done) {
      await engine.stop();
      process.exit(0);
    }
  });
});
input.on('close', () => {
  void queue.then(() => engine.stop()).then(() => process.exit(0));
});
