/**
 * The app's one engine (GitHub issue #59), built from the settings in config/env.ts. Everything
 * else imports `getEngine()` from here and talks to the `Engine` interface only.
 *
 *   BOT_ENGINE=stockfish (default) → the process pool; unavailable until STOCKFISH_PATH is set
 *   BOT_ENGINE=fake                → the scripted fake (test database only, see env.ts)
 *
 * No process starts here: the pool starts Stockfish when the first request needs it.
 */
import { env } from '../config/env.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { EnginePool } from './engine-pool.js';
import { FakeEngine, fakeLineScript } from './fake-engine.js';
import { spawnStockfish } from './uci-engine.js';
import type { Engine, EngineStatus } from './types.js';

const logger = rootLogger.child({ service: 'engine' });

let engine: Engine | undefined;

/** The engine the settings ask for (not started: processes start on the first request). */
export function createEngineFromEnv(): Engine {
  if (env.BOT_ENGINE === 'fake') return new FakeEngine(fakeLineScript(env.BOT_FAKE_LINE));
  return new EnginePool({
    size: env.BOT_ENGINE_POOL_SIZE,
    queueTimeoutMs: env.BOT_QUEUE_TIMEOUT_MS,
    maxMovetimeMs: env.BOT_MAX_MOVETIME_MS,
    hashMb: env.BOT_ENGINE_HASH_MB,
    spawn: env.STOCKFISH_PATH ? spawnStockfish(env.STOCKFISH_PATH) : undefined,
    unavailableReason: 'STOCKFISH_PATH is not set',
  });
}

/** At startup (server.ts): build the engine and log how it is configured. */
export function startEngine(): Engine {
  engine ??= createEngineFromEnv();
  const { kind, state, reason, size } = engine.status();
  logger.info('engine configured', { kind, state, ...(reason && { reason }), size });
  return engine;
}

/** The app's engine (built on first use if startEngine wasn't called, e.g. in tests). */
export function getEngine(): Engine {
  return (engine ??= createEngineFromEnv());
}

export function getEngineStatus(): EngineStatus {
  return getEngine().status();
}

/** At shutdown: stop every process (no orphans). */
export async function stopEngine(): Promise<void> {
  const current = engine;
  engine = undefined;
  await current?.stop();
}

/** Tests: use this engine (e.g. a FakeEngine with a script) instead of the configured one. */
export function setEngine(replacement: Engine | undefined): void {
  engine = replacement;
}

export * from './types.js';
export * from './strength.js';
export * from './characters.js';
export * from './style.js';
export { FakeEngine, fakeLineScript, type FakeEngineScript } from './fake-engine.js';
