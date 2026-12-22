/**
 * The WebSocket server: real-time connection between the players' browsers and the server.
 *
 * It shares the HTTP server's port. One connection = one player's seat in one game (GitHub
 * issue #86): the browser connects to /ws/games/<gameId> (ws://localhost:3000/ws/games/<gameId>).
 *
 * Life of a connection:
 *   1. browser connects; the connection request carries the session cookies and an Origin
 *      header. A page from a site that isn't allowed is refused (HTTP 403), and a URL that isn't
 *      /ws/games/<well-formed game id> too (HTTP 404); no connection either way.
 *   2. the server checks, in order:
 *        the cookies   (no cookie or a bad token → closed with AUTH_FAILED; access token
 *                       expired but a refresh token sent → closed with TOKEN_EXPIRED: renew
 *                       over HTTP, then connect again)
 *        the game      (not in memory → closed with GAME_NOT_FOUND)
 *        the seat      (not one of its players → closed with NOT_A_PLAYER)
 *        the limit     (too many connections → closed with TOO_MANY_REQUESTS)
 *      then sends 'authenticated', 'game_state' and 'opponent_presence'; nothing to send first
 *   3. from then on the server pushes 'game_state' whenever the game changes, and
 *      'opponent_presence' when the opponent connects or disconnects
 *   4. browser sends game actions (move, resign, draw offers, rematch), all on this game
 *   5. it ends when:
 *        the game leaves server memory (rematch window over, rematch started, cancelled,
 *        removed) → closed with GAME_ENDED, after the last 'game_state'. After a rematch the
 *        browser connects to game.rematch.nextGameId
 *        the access token runs out (checked on each message and by the heartbeat), or the user
 *        logs out → closed with TOKEN_EXPIRED: renew over HTTP, then connect again. After a
 *        logout only the other devices can renew; the browser that logged out goes to login.
 *
 * Reconnecting (page refresh, lost network) is the same as connecting the first time; the
 * browser receives the full current state. Clocks keep running while a player is disconnected.
 *
 * Message format: see protocol.ts.
 */
import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer, type RawData } from 'ws';
import { env } from '../config/env.js';
import { GAME_ID_PATTERN } from '../game/game-id.js';
import {
  readAppClient,
  readAppClientFromUserAgent,
  type AppClient,
} from '../lib/auth/app-client.js';
import { findRequiredUpgrade } from '../lib/auth/app-version.js';
import { isAllowedOrigin, isAppOrigin } from '../lib/auth/allowed-origins.js';
import { readSessionTokens, type SessionTokens } from '../lib/auth/session-cookies.js';
import { AppError, buildFieldIssues, type FieldIssue } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { emitGameUpdated, onGameRemoved, onGameUpdated } from '../services/game-events.js';
import * as gamesService from '../services/games.service.js';
import {
  SESSION_PROBLEM_MESSAGES,
  authenticatePlayer,
  getPlayerLogFields,
} from '../services/players.service.js';
import { onSessionEnded } from '../services/session-events.js';
import { consumeTicket } from '../services/ws-tickets.service.js';
import { buildPlayerView } from '../game/clock.js';
import type { Game } from '../game/types.js';
import { recordRateLimited } from '../services/insights/live-metrics.js';
import { GameRooms, type Connection } from './game-rooms.js';
import { MessageRateLimiter, type MessageLimits } from './message-rate-limiter.js';
import { CLOSE_CODES, clientMessage, type ClientMessage, type ServerMessage } from './protocol.js';

const logger = rootLogger.child({ service: 'websocket' });

/** Connections are opened at WEBSOCKET_PATH/<gameId>. */
export const WEBSOCKET_PATH = '/ws/games';

/** Messages are small JSON objects; anything bigger is refused (the connection is closed). */
const MAX_MESSAGE_BYTES = 16 * 1024;

/** Messages per connection (GitHub issue #1): see message-rate-limiter.ts and .env.example. */
const MESSAGE_LIMITS: MessageLimits = {
  messagesPerSecond: env.WS_MESSAGES_PER_SECOND,
  burst: env.WS_MESSAGE_BURST,
  strikesBeforeClose: env.WS_STRIKES_BEFORE_CLOSE,
};

export interface WebSocketServerOptions {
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

// Every open connection, for the admin's live numbers.
const openConnections = new Set<Connection>();

/**
 * Players with at least one open connection, and the connections. The browser connects only on
 * the game page, so this counts players who have a game open (a player with 2 tabs counts once).
 */
/** Ids of the players with a game open, for "online now" (#106); they never leave the server. */
export function playerIdsInGames(): Set<string> {
  const players = new Set<string>();
  for (const { player } of openConnections) {
    if (player) players.add(player.playerId);
  }
  return players;
}

export function countPlayersInGames(): { players: number; connections: number } {
  const players = playerIdsInGames();
  return { players: players.size, connections: openConnections.size };
}

/** Start accepting WebSocket connections on the given HTTP server. */
export function attachWebSocketServer(
  server: Server,
  options: WebSocketServerOptions = {},
): WebSocketServerHandle {
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;

  // The game id read from the URL in verifyClient, handed to the 'connection' handler (`ws`
  // passes the same request object to both). Weak, so a request that never connects is dropped.
  const gameIdsOfAcceptedRequests = new WeakMap<IncomingMessage, string>();
  /** The app (and version) a request said it is, for the minimum version check. */
  const appClientsOfAcceptedRequests = new WeakMap<IncomingMessage, AppClient>();

  /** The player one connection request authenticates as (see Credentials). */
  type Credentials = { ticket: string } | { cookies: SessionTokens };

  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: ({ req }, done) => {
      // CSRF for WebSockets: the browser sends the session cookie with ANY page's connection
      // request, and CORS doesn't apply, so the page's origin is checked here.
      // The apps' page (APP_ORIGINS, GitHub issue #99) may connect only with a ticket: it never
      // uses cookies.
      const fromApp = isAppOrigin(req.headers.origin);
      if (!fromApp && !isAllowedOrigin(req.headers.origin, req.headers.host)) {
        done(false, 403, 'Origin not allowed');
        return;
      }
      if (fromApp && readTicketFromUrl(req.url) === undefined) {
        done(false, 403, 'Origin not allowed without a ticket');
        return;
      }
      // Only /ws/games/<gameId>. Whether the game exists is checked after the session (a 404
      // here would tell anyone, logged in or not, which game ids exist).
      const gameId = readGameIdFromUrl(req.url);
      if (gameId === undefined) {
        done(false, 404, 'Not found');
        return;
      }
      // Token-based apps say which version they are in the `client` query (GitHub issue #100):
      // a socket request can't carry custom headers. Not an app and version → 400. The
      // cookie-based app (#145) says it in its User-Agent, which the WebView sends here too.
      let client: AppClient | undefined;
      try {
        client =
          readAppClient(readQueryParam(req.url, 'client')) ??
          readAppClientFromUserAgent(req.headers['user-agent']);
      } catch {
        done(false, 400, 'Unknown app or version');
        return;
      }
      if (client) appClientsOfAcceptedRequests.set(req, client);
      gameIdsOfAcceptedRequests.set(req, gameId);
      done(true);
    },
  });
  const connections = new Map<WebSocket, Connection>();
  const rooms = new GameRooms();

  let connectionCount = 0;

  wss.on('connection', (socket, req) => {
    const gameId = gameIdsOfAcceptedRequests.get(req);
    gameIdsOfAcceptedRequests.delete(req);
    // Can't happen: every request reaching here passed verifyClient, which stored its game id.
    if (gameId === undefined) {
      socket.terminate();
      return;
    }
    const connection: Connection = {
      id: `c${++connectionCount}`,
      socket,
      gameId,
      isAlive: true,
      rateLimiter: new MessageRateLimiter(MESSAGE_LIMITS, Date.now()),
    };
    connections.set(socket, connection);
    openConnections.add(connection);

    socket.on('pong', () => {
      connection.isAlive = true;
    });

    socket.on('message', (data, isBinary) => {
      handleMessage(connection, data, isBinary);
    });

    socket.on('close', () => {
      leaveRoom(connection); // tells the opponent if this was the player's last connection
      connections.delete(socket);
      openConnections.delete(connection);
    });

    socket.on('error', (error) => {
      // e.g. a message over MAX_MESSAGE_BYTES. `ws` closes the connection itself.
      logger.warn('websocket error', { ...getConnectionLogFields(connection), err: error });
    });

    // An app older than MIN_ANDROID_VERSION: closed with 4426 (reason: the minimum), first.
    // Closed after the upgrade, not refused before it: a browser hides why an upgrade failed.
    const upgrade = findRequiredUpgrade(appClientsOfAcceptedRequests.get(req));
    if (upgrade) {
      socket.close(CLOSE_CODES.UPGRADE_REQUIRED, upgrade.minVersion);
      return;
    }

    // A ticket, if the URL has one, replaces the cookies: it says exactly who and which game.
    const ticket = readTicketFromUrl(req.url);
    void connectToGame(
      connection,
      ticket !== undefined ? { ticket } : { cookies: readSessionTokens(req.headers.cookie) },
    );
  });

  // ── Heartbeat ──────────────────────────────────────────────────────────────
  // A browser that loses its network (laptop closed, Wi-Fi gone) does not say goodbye; its
  // connection would look open forever. Every interval we ping each connection; one that did
  // not answer the PREVIOUS ping is dead and gets terminated (which triggers 'close' above).
  // A connection whose access token ran out is closed too, even if it sends nothing.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const connection of connections.values()) {
      if (!connection.isAlive) {
        connection.socket.terminate();
        continue;
      }
      if (hasSessionExpired(connection, now)) {
        closeExpiredSession(connection);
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

  // ── A game left server memory: its connections have nothing left to do ────
  // The service emits this after the game's last update, so the pages see the final state
  // (e.g. rematch.nextGameId) before the close.
  const stopListeningToRemovals = onGameRemoved((gameId) => {
    for (const connection of rooms.connectionsIn(gameId)) {
      connection.socket.close(CLOSE_CODES.GAME_ENDED, 'Game ended');
    }
  });

  // ── Logout: the user's open connections must renew their session ──────────
  const stopListeningToSessions = onSessionEnded((userId) => {
    closeConnectionsOf(userId);
  });

  /**
   * Close every open connection of this user with TOKEN_EXPIRED. Each one tries to renew its
   * session: tabs of the browser that logged out can't (its cookies and login are gone) and go
   * to the login page; the user's other devices renew and reconnect. Logout ends one device's
   * login, so it must not log the other devices out.
   */
  function closeConnectionsOf(userId: string): void {
    for (const connection of connections.values()) {
      if (connection.player?.playerId !== userId) continue;
      logger.info('websocket closed: logged out', getConnectionLogFields(connection));
      connection.socket.close(CLOSE_CODES.TOKEN_EXPIRED, 'Logged out');
    }
  }

  // ── Incoming messages ──────────────────────────────────────────────────────
  function handleMessage(connection: Connection, data: RawData, isBinary: boolean): void {
    // Closing (e.g. just closed for too many messages): what is still arriving is ignored.
    if (connection.socket.readyState !== WebSocket.OPEN) return;

    // First, before any other work: junk and unauthenticated messages count too.
    if (!allowMessage(connection)) return;

    // The session and seat are still being checked: clients must wait for 'authenticated'.
    if (!connection.player) {
      send(connection, {
        type: 'error',
        code: 'NOT_AUTHENTICATED',
        message: "Wait for 'authenticated' before sending messages",
      });
      return;
    }

    // The access token ran out while connected: renew it over HTTP, then connect again.
    // The error first, so the page knows this message was not handled (e.g. drops a move it
    // shows as sent); frames arrive in order, so it comes before the close.
    if (hasSessionExpired(connection, Date.now())) {
      send(connection, {
        type: 'error',
        code: 'TOKEN_EXPIRED',
        message: SESSION_PROBLEM_MESSAGES.TOKEN_EXPIRED,
      });
      closeExpiredSession(connection);
      return;
    }

    const message = parseMessage(data, isBinary);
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
      runGameAction(connection.player.playerId, connection.gameId, message.data);
    } catch (error) {
      if (error instanceof AppError && error.isOperational) {
        send(connection, { type: 'error', code: error.code, message: error.message });
      } else {
        logger.error('unhandled websocket error', {
          ...getConnectionLogFields(connection),
          err: error,
          type: message.data.type,
        });
        send(connection, {
          type: 'error',
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
        });
      }
    }
  }

  /**
   * Count the message against the connection's limit. False: ignore it (an error RATE_LIMITED
   * was sent, or the connection was closed for sending too many).
   */
  function allowMessage(connection: Connection): boolean {
    const decision = connection.rateLimiter.checkMessage(Date.now());
    if (decision === 'allow') return true;

    if (decision === 'warn') {
      send(connection, {
        type: 'error',
        code: 'RATE_LIMITED',
        message: 'Too many messages: slow down',
      });
    } else if (decision === 'close') {
      logger.warn('websocket closed: too many messages', getConnectionLogFields(connection));
      recordRateLimited();
      connection.socket.close(CLOSE_CODES.TOO_MANY_REQUESTS, 'Too many messages');
    }
    return false;
  }

  /**
   * Check the session cookies (or the app's ticket), the game and the seat; then put the
   * connection in the game's room and send the current state. With an expired access token the
   * browser must renew it first (over HTTP: only that can hand out new cookies). A bad ticket
   * (unknown, used, expired, another game's) closes with AUTH_FAILED: the app asks for a new one.
   */
  async function connectToGame(connection: Connection, credentials: Credentials): Promise<void> {
    const session =
      'ticket' in credentials
        ? (consumeTicket(credentials.ticket, connection.gameId) ?? {
            problem: 'INVALID_TOKEN' as const,
          })
        : await authenticatePlayer(credentials.cookies);
    // Closed during the check (the browser left, or too many messages): nothing to do.
    if (connection.socket.readyState !== WebSocket.OPEN) return;
    if ('problem' in session) {
      const closeCode =
        session.problem === 'TOKEN_EXPIRED' ? CLOSE_CODES.TOKEN_EXPIRED : CLOSE_CODES.AUTH_FAILED;
      connection.socket.close(closeCode, SESSION_PROBLEM_MESSAGES[session.problem]);
      return;
    }

    const game = findSeat(connection, session.player.playerId);
    if (!game) return; // closed with GAME_NOT_FOUND or NOT_A_PLAYER

    if (countConnectionsOf(session.player.playerId) >= env.WS_MAX_CONNECTIONS_PER_PLAYER) {
      logger.warn('websocket refused: too many connections', {
        ...getConnectionLogFields(connection),
        limit: env.WS_MAX_CONNECTIONS_PER_PLAYER,
        ...getPlayerLogFields(session.player),
      });
      recordRateLimited();
      connection.socket.close(CLOSE_CODES.TOO_MANY_REQUESTS, 'Too many connections');
      return;
    }

    connection.player = session.player;
    connection.sessionExpiresAt = session.sessionExpiresAt;
    send(connection, { type: 'authenticated', player: buildPlayerView(session.player) });

    const alreadySent = enterRoom(connection);
    if (!alreadySent) sendGameState(connection, game);
    send(connection, {
      type: 'opponent_presence',
      connected: isOpponentPresent(connection.gameId, session.player.playerId),
    });
  }

  /**
   * The connection's game, if this player has a seat in it. Otherwise the connection is closed
   * (GAME_NOT_FOUND or NOT_A_PLAYER) and undefined is returned.
   */
  function findSeat(connection: Connection, playerId: string): Game | undefined {
    try {
      return gamesService.verifyPlayerInGame(connection.gameId, playerId).game;
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (error.code === 'NOT_A_PLAYER') {
        connection.socket.close(CLOSE_CODES.NOT_A_PLAYER, 'Not a player in this game');
      } else {
        connection.socket.close(CLOSE_CODES.GAME_NOT_FOUND, 'Game not found');
      }
      return undefined;
    }
  }

  /** The access token this connection was opened with has run out (GitHub issue #2). */
  function hasSessionExpired(connection: Connection, now: number): boolean {
    return connection.sessionExpiresAt !== undefined && now >= connection.sessionExpiresAt;
  }

  function closeExpiredSession(connection: Connection): void {
    logger.info('websocket closed: access expired', getConnectionLogFields(connection));
    connection.socket.close(CLOSE_CODES.TOKEN_EXPIRED, SESSION_PROBLEM_MESSAGES.TOKEN_EXPIRED);
  }

  /** Open, authenticated connections of this player (one per game tab). */
  function countConnectionsOf(playerId: string): number {
    let count = 0;
    for (const connection of connections.values()) {
      if (connection.player?.playerId === playerId) count++;
    }
    return count;
  }

  /**
   * A game action on the connection's game. The service throws an AppError (GAME_NOT_FOUND,
   * NOT_YOUR_TURN, ILLEGAL_MOVE, NO_DRAW_OFFER, DRAW_TOO_EARLY, …), which handleMessage turns
   * into an 'error' message for this connection only. On success the service emits a game
   * update, which reaches every connection in the game's room (this one included).
   */
  function runGameAction(playerId: string, gameId: string, message: ClientMessage): void {
    switch (message.type) {
      case 'move': {
        const { from, to, promotion } = message;
        gamesService.makeMove(gameId, playerId, { from, to, ...(promotion && { promotion }) });
        return;
      }
      case 'resign':
        gamesService.resign(gameId, playerId);
        return;
      case 'offer_draw':
        gamesService.offerDraw(gameId, playerId);
        return;
      case 'accept_draw':
        gamesService.acceptDraw(gameId, playerId);
        return;
      case 'decline_draw':
        gamesService.declineDraw(gameId, playerId);
        return;
      case 'offer_rematch':
        gamesService.offerRematch(gameId, playerId);
        return;
      case 'accept_rematch':
        gamesService.acceptRematch(gameId, playerId);
        return;
      case 'decline_rematch':
        gamesService.declineRematch(gameId, playerId);
        return;
    }
  }

  // ── Rooms and presence ─────────────────────────────────────────────────────
  // "Present" = the player has at least one open connection in the game's room. The opponent
  // is told when a player goes from 0 connections to 1 (connected) or from 1 to 0
  // (disconnected). A second tab or a quick refresh in another tab changes nothing.

  /**
   * Put the connection in its game's room. Returns true if the room (this connection included)
   * was already sent the new game state (because a reconnect deadline changed).
   */
  function enterRoom(connection: Connection): boolean {
    const { gameId } = connection;
    const playerId = connection.player!.playerId;
    const wasPresent = rooms.hasPlayer(gameId, playerId);
    rooms.enter(connection);
    if (!wasPresent) tellOpponent(gameId, playerId, true);
    return syncPresenceAndTell(gameId);
  }

  function leaveRoom(connection: Connection): void {
    if (!rooms.leave(connection)) return; // never entered (refused while connecting)
    const { gameId } = connection;
    const playerId = connection.player!.playerId;
    if (!rooms.hasPlayer(gameId, playerId)) tellOpponent(gameId, playerId, false);
    syncPresenceAndTell(gameId);
    endRematchWindowIfPlayerLeft(gameId);
  }

  /**
   * A finished game's rematch window ends as soon as either player has no open connection to
   * it (left the page, reloaded, went to the rematch, lost the network): the game is removed
   * from memory (see gamesService.closeFinishedGame).
   */
  function endRematchWindowIfPlayerLeft(gameId: string): void {
    const game = gamesService.findGame(gameId);
    if (game?.status !== 'finished') return; // already removed, or not over
    const present = getPresentPlayers(game);
    if (!present.white || !present.black) gamesService.closeFinishedGame(gameId);
  }

  /**
   * Which players of this game have at least one connection in its room. The bot never has one:
   * syncPresence counts it as present for the reconnect rule, while a finished bot game closes
   * right after its final state (no rematch with the bot; #61 makes that explicit).
   */
  function getPresentPlayers(game: Game): Record<'white' | 'black', boolean> {
    return {
      white: game.white !== null && rooms.hasPlayer(game.gameId, game.white.playerId),
      black: game.black !== null && rooms.hasPlayer(game.gameId, game.black.playerId),
    };
  }

  /** Update the game's reconnect deadlines (no message sent; see syncPresenceAndTell). */
  function syncPresenceOf(game: Game): boolean {
    return gamesService.syncPresence(game, getPresentPlayers(game));
  }

  /**
   * After someone entered or left the room: update the game's reconnect deadlines and, if they
   * changed, send everyone the new state ("Black disconnected, 0:59 to come back" or cleared).
   */
  function syncPresenceAndTell(gameId: string): boolean {
    const game = gamesService.findGame(gameId);
    // No game: it was removed (e.g. the rematch window just ended).
    if (!game || !syncPresenceOf(game)) return false;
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
  function isOpponentPresent(gameId: string, playerId: string): boolean {
    // The bot never connects, and is always there (#60).
    if (gamesService.findGame(gameId)?.bot) return true;
    return rooms.connectionsIn(gameId).some((c) => c.player?.playerId !== playerId);
  }

  // ── Outgoing messages ──────────────────────────────────────────────────────
  function sendGameState(connection: Connection, game: Game): void {
    const yourColor =
      connection.player && gamesService.getColorOf(game, connection.player.playerId);
    if (yourColor) {
      send(connection, { type: 'game_state', game: gamesService.getGameView(game), yourColor });
    }
  }

  return {
    close() {
      clearInterval(heartbeat);
      stopListening();
      stopListeningToRemovals();
      stopListeningToSessions();
      for (const connection of connections.values()) {
        connection.socket.close(CLOSE_CODES.SERVER_SHUTDOWN, 'Server shutting down');
      }
      wss.close();
    },
  };
}

/**
 * The game id in a connection URL "/ws/games/<gameId>" (a query string is ignored), or
 * undefined if the URL is anything else or the id is not well-formed.
 */
/** One value of the URL's query string ("?ticket=…&client=…"), or undefined. */
function readQueryParam(url: string | undefined, name: string): string | undefined {
  const query = url?.split('?')[1];
  return new URLSearchParams(query ?? '').get(name) ?? undefined;
}

/** The app's single-use ticket in the URL (GitHub issue #99), or undefined. */
function readTicketFromUrl(url: string | undefined): string | undefined {
  return readQueryParam(url, 'ticket');
}

function readGameIdFromUrl(url: string | undefined): string | undefined {
  const prefix = `${WEBSOCKET_PATH}/`;
  const path = url?.split('?')[0];
  if (!path?.startsWith(prefix)) return undefined;
  const gameId = path.slice(prefix.length);
  return GAME_ID_PATTERN.test(gameId) ? gameId : undefined;
}

/** What every log line about a connection carries: its id, its game and, once known, its player. */
function getConnectionLogFields(connection: Connection) {
  return {
    conn: connection.id,
    gameId: connection.gameId,
    ...(connection.player && getPlayerLogFields(connection.player)),
  };
}

function send(connection: Connection, message: ServerMessage): void {
  if (connection.socket.readyState === WebSocket.OPEN) {
    connection.socket.send(JSON.stringify(message));
  }
}

type ParseResult =
  | { success: true; data: ClientMessage }
  | { success: false; error: string; details?: FieldIssue[] };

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
      details: buildFieldIssues(result.error, 'message'),
    };
  }
  return { success: true, data: result.data };
}
