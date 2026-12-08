/**
 * Process entry point — owns everything about RUNNING the app:
 * create the HTTP server, bind the port, react to process-level failures,
 * and shut down gracefully when asked to stop.
 */
import { createServer, type Server } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './lib/logger/index.js';
import {
  attachWebSocketServer,
  WEBSOCKET_PATH,
  type WebSocketServerHandle,
} from './websocket/ws-server.js';
import { checkDatabaseConnection, closeDatabase } from './db/client.js';
import { removeStaleWaitingGames } from './services/games.service.js';

// How long running requests get to finish during shutdown before we force-exit.
const SHUTDOWN_TIMEOUT_MS = 10_000;

// How often to remove games that nobody joined (see WAITING_GAME_TTL_MS).
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

// Set when shutdown starts, so a second signal (e.g. SIGTERM arriving after Ctrl+C)
// doesn't start a second shutdown.
let shuttingDown = false;

// Last-resort safety nets. Reaching these means a bug escaped every other handler;
// the process may be in an unknown state, so log loudly and exit (a supervisor restarts it).
process.on('unhandledRejection', (reason) => {
  logger.fatal('unhandled promise rejection', { err: reason });
  process.exit(1);
});
process.on('uncaughtException', (error) => {
  logger.fatal('uncaught exception', { err: error });
  process.exit(1);
});

async function start(): Promise<void> {
  // The database first: without it nobody can sign up or log in, so don't start at all.
  // (A missing DATABASE_URL already stopped the start in config/env.ts.)
  await checkDatabaseConnection(); // fails at once if Neon can't be reached
  logger.info('database connected');

  const app = createApp();
  const server = createServer(app);
  // WebSockets share the HTTP server's port (path /ws).
  const wsServer = attachWebSocketServer(server);

  server.on('error', (error) => {
    // Typically EADDRINUSE (port taken) or EACCES (port needs privileges).
    logger.fatal('HTTP server error', { err: error });
    process.exit(1);
  });

  server.listen(env.PORT, env.HOST, () => {
    const host = env.HOST === '0.0.0.0' ? 'localhost' : env.HOST;
    logger.info('server listening', {
      url: `http://${host}:${env.PORT}`,
      websocket: `ws://${host}:${env.PORT}${WEBSOCKET_PATH}`,
      nodeEnv: env.NODE_ENV,
    });
  });

  // Games live in memory, so abandoned ones must be removed or memory keeps growing.
  const cleanup = setInterval(() => {
    const removed = removeStaleWaitingGames();
    if (removed > 0) logger.info('removed games nobody joined', { removed });
  }, CLEANUP_INTERVAL_MS);
  cleanup.unref(); // this timer alone must not keep the process alive

  // SIGTERM = the hosting platform asks us to stop (deploy, restart, scale down).
  // SIGINT  = Ctrl+C in the terminal.
  // `once`: pressing Ctrl+C a SECOND time skips the graceful path and kills the process.
  process.once('SIGTERM', () => shutdown(server, wsServer, 'SIGTERM'));
  process.once('SIGINT', () => shutdown(server, wsServer, 'SIGINT'));
}

/**
 * Graceful shutdown:
 *   1. close every WebSocket connection (browsers see close code 1001 and can reconnect),
 *   2. stop accepting new HTTP connections and let running requests finish,
 *   3. close the database connections,
 *   4. exit.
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

  // server.close() calls its callback once the last running request has finished.
  server.close(() => {
    closeDatabase()
      .catch((error: unknown) => logger.error('closing the database failed', { err: error }))
      .finally(() => {
        logger.info('shutdown complete');
        process.exit(0);
      });
  });
}

start().catch((error: unknown) => {
  logger.fatal('server could not start', { err: error });
  process.exit(1);
});
