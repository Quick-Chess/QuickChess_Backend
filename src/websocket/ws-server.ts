/**
 * The WebSocket server: real-time connection between the players' browsers and the server.
 *
 * It shares the HTTP server's port, at the path /ws (ws://localhost:3000/ws).
 *
 * Life of a connection:
 *   1. browser connects
 *   2. browser sends { type: 'auth', token } → server answers 'authenticated'
 *      (no valid auth within AUTH_TIMEOUT_MS → connection closed)
 *   3. browser sends { type: 'enter_game', gameId } → server answers 'game_state' and
 *      'opponent_presence'
 *   4. from then on the server pushes 'game_state' whenever that game changes, and
 *      'opponent_presence' when the opponent connects or disconnects
 *   5. browser sends game actions (move, resign, draw offers, rematch)
 *
 * Reconnecting (page refresh, lost network) is the same as connecting the first time: auth,
 * then enter_game; the browser receives the full current state. Clocks keep running while a
 * player is disconnected.
 *
 * Message format: see protocol.ts.
 */
import type { Server } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { AppError, ForbiddenError } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { emitGameUpdated, onGameUpdated } from '../services/game-events.js';
import * as gamesService from '../services/games.service.js';
import { findPlayerByToken } from '../services/players.service.js';
import type { Game } from '../game/types.js';
import { GameRooms, type Connection } from './game-rooms.js';
import {
  CLOSE_CODES,
  clientMessage,
  type ClientMessage,
  type GameActionMessage,
  type ServerMessage,
} from './protocol.js';

const logger = rootLogger.child({ module: 'websocket' });

export const WEBSOCKET_PATH = '/ws';

/** Messages are small JSON objects; anything bigger is refused (the connection is closed). */
const MAX_MESSAGE_BYTES = 16 * 1024;

export interface WebSocketServerOptions {
  /** How long a new connection has to authenticate. Default 5 seconds. */
  authTimeoutMs?: number;
  /**
   * How often to check that connections are still alive. Default 10 seconds: a lost network is
   * noticed within 10–20 s, so the 1-minute disconnect rule starts close to when it happened.
   */
  heartbeatIntervalMs?: number;
}

export interface WebSocketServerHandle {
  /** Close every connection and stop the WebSocket server. */
  close(): void;
}

/** Start accepting WebSocket connections on the given HTTP server. */
export function attachWebSocketServer(
  server: Server,
  options: WebSocketServerOptions = {},
): WebSocketServerHandle {
  const authTimeoutMs = options.authTimeoutMs ?? 5_000;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;

  const wss = new WebSocketServer({ server, path: WEBSOCKET_PATH, maxPayload: MAX_MESSAGE_BYTES });
  const connections = new Map<WebSocket, Connection>();
  const rooms = new GameRooms();

  let connectionCount = 0;

  wss.on('connection', (socket) => {
    const connection: Connection = { id: `c${++connectionCount}`, socket, isAlive: true };
    connections.set(socket, connection);

    const authTimer = setTimeout(() => {
      if (!connection.player) {
        socket.close(CLOSE_CODES.AUTH_TIMEOUT, 'Authentication timed out');
      }
    }, authTimeoutMs);

    socket.on('pong', () => {
      connection.isAlive = true;
    });

    socket.on('message', (data, isBinary) => {
      handleMessage(connection, data, isBinary, authTimer);
    });

    socket.on('close', () => {
      clearTimeout(authTimer);
      leaveRoom(connection); // tells the opponent if this was the player's last connection
      connections.delete(socket);
    });

    socket.on('error', (error) => {
      // e.g. a message over MAX_MESSAGE_BYTES. `ws` closes the connection itself.
      logger.warn('websocket error', {
        conn: connection.id,
        err: error,
        player: connection.player?.name,
      });
    });
  });

  // ── Heartbeat ──────────────────────────────────────────────────────────────
  // A browser that loses its network (laptop closed, Wi-Fi gone) does not say goodbye; its
  // connection would look open forever. Every interval we ping each connection; one that did
  // not answer the PREVIOUS ping is dead and gets terminated (which triggers 'close' above).
  const heartbeat = setInterval(() => {
    for (const connection of connections.values()) {
      if (!connection.isAlive) {
        connection.socket.terminate();
        continue;
      }
      connection.isAlive = false;
      connection.socket.ping();
    }
  }, heartbeatIntervalMs);
  heartbeat.unref();

  // ── Push game changes to the players in that game's room ──────────────────
  const stopListening = onGameUpdated((game) => {
    // E.g. the opponent just joined over HTTP and has not connected yet: their reconnect
    // countdown starts now. The state sent below includes it.
    syncPresenceOf(game);
    const room = rooms.connectionsIn(game.gameId);
    for (const connection of room) {
      sendGameState(connection, game);
    }
    // A game that just finished while a player was already gone (e.g. lost by disconnecting):
    // no rematch is possible, so the window ends now. (After the state above, so the pages
    // first see the result, then "rematch closed".)
    if (game.status === 'finished') endRematchWindowIfPlayerLeft(game.gameId);
  });

  // ── Incoming messages ──────────────────────────────────────────────────────
  function handleMessage(
    connection: Connection,
    data: RawData,
    isBinary: boolean,
    authTimer: NodeJS.Timeout,
  ): void {
    const message = parseMessage(data, isBinary);

    // Before authentication, the ONLY acceptable message is a valid auth. Anything sent while
    // the token is still being checked counts as "not authenticated" too: clients must wait
    // for 'authenticated'.
    if (!connection.player) {
      if (connection.authenticating || !message.success || message.data.type !== 'auth') {
        connection.socket.close(CLOSE_CODES.AUTH_FAILED, 'Authenticate first');
        return;
      }
      void authenticate(connection, message.data.token, authTimer);
      return;
    }

    if (!message.success) {
      send(connection, {
        type: 'error',
        code: 'INVALID_MESSAGE',
        message: message.error,
        ...(message.details && { details: message.details }),
      });
      return;
    }

    try {
      handleAuthenticatedMessage(connection, message.data);
    } catch (error) {
      if (error instanceof AppError && error.isOperational) {
        send(connection, { type: 'error', code: error.code, message: error.message });
      } else {
        logger.error('unhandled websocket error', { err: error, type: message.data.type });
        send(connection, {
          type: 'error',
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
        });
      }
    }
  }

  /** Accepts a guest token or a login token (checking a login token is asynchronous). */
  async function authenticate(
    connection: Connection,
    token: string,
    authTimer: NodeJS.Timeout,
  ): Promise<void> {
    connection.authenticating = true;
    let player;
    try {
      player = await findPlayerByToken(token);
    } catch (error) {
      logger.error('websocket authentication failed', { err: error });
    }
    connection.authenticating = false;

    if (!player) {
      connection.socket.close(CLOSE_CODES.AUTH_FAILED, 'Unknown or expired token');
      return;
    }

    clearTimeout(authTimer);
    connection.player = player;
    send(connection, { type: 'authenticated', player });
  }

  function handleAuthenticatedMessage(connection: Connection, message: ClientMessage): void {
    switch (message.type) {
      case 'auth':
        send(connection, {
          type: 'error',
          code: 'ALREADY_AUTHENTICATED',
          message: 'This connection is already authenticated',
        });
        return;

      case 'enter_game': {
        // Errors are thrown like the game actions' (handleMessage sends them to this connection).
        const game = gamesService.getGame(message.gameId); // 404 GAME_NOT_FOUND
        if (!gamesService.colorOf(game, connection.player!.playerId)) {
          throw new ForbiddenError('You are not a player in this game', { code: 'NOT_A_PLAYER' });
        }
        const alreadySent = enterRoom(connection, game.gameId);
        if (!alreadySent) sendGameState(connection, game);
        send(connection, {
          type: 'opponent_presence',
          connected: opponentIsPresent(game.gameId, connection.player!.playerId),
        });
        return;
      }

      // Game actions. The service throws an AppError (GAME_NOT_FOUND, NOT_YOUR_TURN,
      // ILLEGAL_MOVE, NO_DRAW_OFFER, DRAW_TOO_EARLY, …), which handleMessage turns into an
      // 'error' message for this connection only. On success the service emits a game update,
      // which reaches every connection in the game's room.
      default: {
        const game = runGameAction(connection.player!.playerId, message);
        // A connection that acted without entering the game's room still gets the result.
        if (connection.gameId !== message.gameId) sendGameState(connection, game);
        return;
      }
    }
  }

  function runGameAction(playerId: string, message: GameActionMessage): Game {
    switch (message.type) {
      case 'move': {
        const { gameId, from, to, promotion } = message;
        return gamesService.makeMove(gameId, playerId, {
          from,
          to,
          ...(promotion && { promotion }),
        });
      }
      case 'resign':
        return gamesService.resign(message.gameId, playerId);
      case 'offer_draw':
        return gamesService.offerDraw(message.gameId, playerId);
      case 'accept_draw':
        return gamesService.acceptDraw(message.gameId, playerId);
      case 'decline_draw':
        return gamesService.declineDraw(message.gameId, playerId);
      case 'offer_rematch':
        return gamesService.offerRematch(message.gameId, playerId);
      case 'accept_rematch':
        return gamesService.acceptRematch(message.gameId, playerId);
      case 'decline_rematch':
        return gamesService.declineRematch(message.gameId, playerId);
    }
  }

  // ── Rooms and presence ─────────────────────────────────────────────────────
  // "Present" = the player has at least one open connection in the game's room. The opponent
  // is told when a player goes from 0 connections to 1 (connected) or from 1 to 0
  // (disconnected). A second tab or a quick refresh in another tab changes nothing.

  /**
   * Put the connection in the game's room. Returns true if the room (this connection included)
   * was already sent the new game state (because a reconnect deadline changed).
   */
  function enterRoom(connection: Connection, gameId: string): boolean {
    if (connection.gameId === gameId) return false; // already there (e.g. enter_game twice)
    leaveRoom(connection);

    const playerId = connection.player!.playerId;
    const wasPresent = rooms.hasPlayer(gameId, playerId);
    rooms.enter(connection, gameId);
    if (!wasPresent) tellOpponent(gameId, playerId, true);
    return syncPresenceAndTell(gameId);
  }

  function leaveRoom(connection: Connection): void {
    const { gameId, player } = connection;
    rooms.leave(connection);
    if (gameId === undefined || !player) return;
    if (!rooms.hasPlayer(gameId, player.playerId)) tellOpponent(gameId, player.playerId, false);
    syncPresenceAndTell(gameId);
    endRematchWindowIfPlayerLeft(gameId);
  }

  /**
   * A finished game's rematch window ends as soon as either player has no open connection to
   * it (left the page, reloaded, went to the rematch, lost the network): the game is removed
   * from memory (see gamesService.closeFinishedGame).
   */
  function endRematchWindowIfPlayerLeft(gameId: string): void {
    let game: Game;
    try {
      game = gamesService.getGame(gameId);
    } catch {
      return; // already removed
    }
    if (game.status !== 'finished') return;
    const present = presentPlayers(game);
    if (!present.white || !present.black) gamesService.closeFinishedGame(gameId);
  }

  /** Which players of this game have at least one connection in its room. */
  function presentPlayers(game: Game): Record<'white' | 'black', boolean> {
    return {
      white: game.white !== null && rooms.hasPlayer(game.gameId, game.white.playerId),
      black: game.black !== null && rooms.hasPlayer(game.gameId, game.black.playerId),
    };
  }

  /** Update the game's reconnect deadlines (no message sent; see syncPresenceAndTell). */
  function syncPresenceOf(game: Game): boolean {
    return gamesService.syncPresence(game, presentPlayers(game));
  }

  /**
   * After someone entered or left the room: update the game's reconnect deadlines and, if they
   * changed, send everyone the new state ("Black disconnected, 0:59 to come back" or cleared).
   */
  function syncPresenceAndTell(gameId: string): boolean {
    let game: Game;
    try {
      game = gamesService.getGame(gameId);
    } catch {
      return false; // the game was removed (e.g. an old waiting game)
    }
    if (!syncPresenceOf(game)) return false;
    emitGameUpdated(game);
    return true;
  }

  function tellOpponent(gameId: string, playerId: string, connected: boolean): void {
    for (const other of rooms.connectionsIn(gameId)) {
      if (other.player?.playerId !== playerId)
        send(other, { type: 'opponent_presence', connected });
    }
  }

  /** Only the two players can enter a room, so anyone else in it is the opponent. */
  function opponentIsPresent(gameId: string, playerId: string): boolean {
    return rooms.connectionsIn(gameId).some((c) => c.player?.playerId !== playerId);
  }

  // ── Outgoing messages ──────────────────────────────────────────────────────
  function sendGameState(connection: Connection, game: Game): void {
    const yourColor = connection.player && gamesService.colorOf(game, connection.player.playerId);
    if (yourColor) {
      send(connection, { type: 'game_state', game: gamesService.viewOf(game), yourColor });
    }
  }

  return {
    close() {
      clearInterval(heartbeat);
      stopListening();
      for (const connection of connections.values()) {
        connection.socket.close(CLOSE_CODES.SERVER_SHUTDOWN, 'Server shutting down');
      }
      wss.close();
    },
  };
}

function send(connection: Connection, message: ServerMessage): void {
  if (connection.socket.readyState === WebSocket.OPEN) {
    connection.socket.send(JSON.stringify(message));
  }
}

type ParseResult =
  | { success: true; data: ClientMessage }
  | { success: false; error: string; details?: { path: string; message: string }[] };

/** Turn raw bytes into a validated ClientMessage (or a reason why not). */
function parseMessage(data: RawData, isBinary: boolean): ParseResult {
  if (isBinary) return { success: false, error: 'Messages must be JSON text' };

  let json: unknown;
  try {
    json = JSON.parse(data.toString());
  } catch {
    return { success: false, error: 'Message is not valid JSON' };
  }

  const result = clientMessage.safeParse(json);
  if (!result.success) {
    return {
      success: false,
      error: 'Message failed validation',
      details: result.error.issues.map((issue) => ({
        path: issue.path.length > 0 ? issue.path.map(String).join('.') : 'message',
        message: issue.message,
      })),
    };
  }
  return { success: true, data: result.data };
}
