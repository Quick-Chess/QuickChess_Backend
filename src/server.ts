/**
 * Process entry point — owns everything about RUNNING the app:
 * create the HTTP server, bind the port, react to process-level failures,
 * and shut down gracefully when asked to stop.
 */
import { createServer, type Server } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger as rootLogger } from './lib/logger/index.js';
import {
  attachWebSocketServer,
  WEBSOCKET_PATH,
  type WebSocketServerHandle,
} from './websocket/ws-server.js';
import { checkDatabaseConnection, closeDatabase } from './db/client.js';
import { gameManager, waitForGameSaves } from './services/game-manager.js';
import { startSavingLogs, stopSavingLogs } from './services/logs.service.js';
import {
  startInsightSnapshots,
  stopInsightSnapshots,
} from './services/insights/insight-snapshots.js';
import { startEventLoopMonitor } from './services/insights/server-health.js';
import { startEngine, stopEngine } from './engine/index.js';
import { startBotPlayer } from './services/bot-player.service.js';
import { startBotHints } from './services/bot-hints.service.js';
import { ensureDefaultAdmin } from './services/default-admin.service.js';
import { isEmailConfigured } from './services/email.service.js';

const logger = rootLogger.child({ service: 'server' });

/** Stops the bot move loop (set at startup). */
let stopBotPlayer: (() => void) | undefined;
let stopBotHints: (() => void) | undefined;

// How long running requests get to finish during shutdown before we force-exit.
const SHUTDOWN_TIMEOUT_MS = 10_000;

// How often the cleanup runs: a safety net for waiting games left over (see WAITING_GAME_TTL_MS).
const CLEANUP_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours

// Set when shutdown starts, so a second signal (e.g. SIGTERM arriving after Ctrl+C)
// doesn't start a second shutdown.
let shuttingDown = false;

// Last-resort safety nets. Reaching these means a bug escaped every other handler;
// the process may be in an unknown state, so log loudly and exit (a supervisor restarts it).
process.on('unhandledRejection', (reason) => crash('unhandled promise rejection', reason));
process.on('uncaughtException', (error) => crash('uncaught exception', error));

/** Log it, save the waiting log entries (2 seconds at most), and exit. */
function crash(message: string, error: unknown): void {
  logger.fatal(message, { err: error });
  setTimeout(() => process.exit(1), 2_000);
  void stopSavingLogs().finally(() => process.exit(1));
}

async function start(): Promise<void> {
  // The database first: without it nobody can sign up or log in, so don't start at all.
  // (No database configured, or two, already stopped the start in config/env.ts.)
  await checkDatabaseConnection(); // fails at once if Neon can't be reached
  const savingLogs = startSavingLogs();
  logger.info('database connected', {
    database:
      env.databaseTarget === 'test'
        ? 'test (shared and PUBLIC: use fake data only; deleted after 7 days)'
        : 'DATABASE_URL',
    logs: savingLogs ? 'console and database' : 'console only',
  });
  // The dashboard's account (ADMIN_* in .env, GitHub issue #133), if it doesn't exist yet.
  await ensureDefaultAdmin();
  if (!isEmailConfigured() && !env.TEST_VERIFICATION_CODE) {
    logger.error(
      'new players cannot finish signing up: AWS_* or MAIL_FROM missing in .env, so no ' +
        'verification code is sent',
    );
  }

  startEventLoopMonitor(); // Insights: how busy the server is (#106)
  startInsightSnapshots(); // Insights: the live numbers every 5 minutes
  const engine = startEngine(); // bot games' chess engine (#59): processes start when needed
  if (env.BOT_GAMES_ENABLED) {
    // One process now, so GET /bots knows the engine's name and Elo range at once (#62).
    engine.warmUp().catch((error: unknown) => {
      logger.error('bot games are on but the engine did not start', { err: error });
    });
  }
  stopBotPlayer = startBotPlayer(); // plays the bot's side of bot games (#60)
  stopBotHints = startBotHints(); // aborts a hint whose position changed (#142)

  const app = createApp();
  const server = createServer(app);
  // WebSockets share the HTTP server's port (path /ws/games/<gameId>).
  const wsServer = attachWebSocketServer(server);

  server.on('error', (error) => {
    // Typically EADDRINUSE (port taken) or EACCES (port needs privileges).
    crash('HTTP server error', error);
  });

  // No address given: listens on all of the machine's addresses. On EC2 only nginx should reach
  // it, so the security group must keep this port closed.
  server.listen(env.PORT, () => {
    logger.info('server listening', {
      url: `http://localhost:${env.PORT}`,
      websocket: `ws://localhost:${env.PORT}${WEBSOCKET_PATH}/<gameId>`,
    });
  });

  // Abandoned waiting games are normally removed within a minute (the creator-away rule); this
  // catches any left over, so memory can't keep growing.
  const cleanup = setInterval(() => {
    const removed = gameManager.removeStaleWaitingGames();
    if (removed > 0) logger.info('removed games still waiting after 4 hours', { removed });
  }, CLEANUP_INTERVAL_MS);
  cleanup.unref(); // this timer alone must not keep the process alive

  // SIGTERM = a request to stop (e.g. the service being stopped or restarted).
  // SIGINT  = Ctrl+C in the terminal.
  // `once`: pressing Ctrl+C a SECOND time skips the graceful path and kills the process.
  process.once('SIGTERM', () => shutdown(server, wsServer, 'SIGTERM'));
  process.once('SIGINT', () => shutdown(server, wsServer, 'SIGINT'));
}

/**
 * Graceful shutdown:
 *   1. close every WebSocket connection (browsers see close code 1001 and can reconnect),
 *   2. stop accepting new HTTP connections and let running requests finish,
 *   3. stop the chess engine's processes (no orphans), wait for finished games still being
 *      saved, and save the waiting log entries,
 *   4. close the database connections,
 *   5. exit.
 * If requests are still running after SHUTDOWN_TIMEOUT_MS, exit anyway.
 */
function shutdown(server: Server, wsServer: WebSocketServerHandle, signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutdown started', { signal });

  const forceExit = setTimeout(() => {
    logger.error('shutdown timed out — forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  forceExit.unref(); // this timer alone must not keep the process alive

  wsServer.close();
  stopInsightSnapshots();
  stopBotPlayer?.(); // no new bot moves; searches under way are aborted
  stopBotHints?.(); // hints under way are aborted

  // server.close() calls its callback once the last running request has finished.
  server.close(() => {
    Promise.allSettled([stopEngine(), waitForGameSaves()])
      .then(stopSavingLogs)
      .then(closeDatabase)
      .catch((error: unknown) => logger.error('closing the database failed', { err: error }))
      .finally(() => {
        logger.info('shutdown complete');
        process.exit(0);
      });
  });
}

start().catch((error: unknown) => {
  crash('server could not start', error);
});
