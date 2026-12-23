/**
 * The WebSocket server: real-time connection between the players' browsers and the server.
 *
 * It shares the HTTP server's port. One connection = one player's seat in one game (GitHub
 * issue #86): the browser connects to /ws/games/<gameId> (ws://localhost:3000/ws/games/<gameId>).
 *
 * Life of a connection:
 *   1. browser connects; the connection request carries the session cookie and an Origin
 *      header. A page from a site that isn't allowed is refused (HTTP 403), and a URL that isn't
 *      /ws/games/<well-formed game id> too (HTTP 404); no connection either way.
 *   2. the server checks, in order:
 *        the session   (better-auth's, read from the database: none, expired or ended → closed
 *                       with AUTH_FAILED; sign in again)
 *        the game      (not in memory → closed with GAME_NOT_FOUND)
 *        the seat      (not one of its players → closed with NOT_A_PLAYER)
 *        the limit     (too many connections → closed with TOO_MANY_REQUESTS)
 *      then sends 'authenticated', 'game_state' and 'opponent_presence'; nothing to send first.
 *      Messages that arrive during the check (up to MAX_HELD_MESSAGES) are held and handled
 *      after that, in order; a refused connection drops them
 *   3. from then on the server pushes 'game_state' whenever the game changes, and
 *      'opponent_presence' when the opponent connects or disconnects
 *   4. browser sends game actions (move, resign, draw offers, rematch, takeback), all on this game
 *   5. it ends when:
 *        the game leaves server memory (rematch window over, rematch started, cancelled,
 *        removed) → closed with GAME_ENDED, after the last 'game_state'. After a rematch the
 *        browser connects to game.rematch.nextGameId
 *        its session is signed out: "Log out" on that device, or a sign-in on another device
 *        (one device per account, auth.ts) → closed at once with TOKEN_EXPIRED, reason
 *        "Signed out" / "Signed in on another device" (services/session-events.ts). The new
 *        device opens the running game and plays on
 *        its session runs out: never while its game is waiting or in play (the player finishes
 *        it); read again when the game ends, and by the heartbeat after that (use renews it)
 *        → closed with TOKEN_EXPIRED, "Session expired"
 *        the session check on connect fails (e.g. the database) → closed with SERVER_ERROR;
 *        the server and its other connections go on
 *
 * WebSocket session reads never renew the session (a socket can't deliver the new cookie);
 * only HTTP requests do (players.service.ts).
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
import { readAppClientFromUserAgent } from '../lib/auth/app-client.js';
import { findRequiredUpgrade } from '../lib/auth/app-version.js';
import { isAllowedOrigin } from '../lib/auth/allowed-origins.js';
import { AppError, buildFieldIssues, type FieldIssue } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { emitGameUpdated, onGameRemoved, onGameUpdated } from '../services/game-events.js';
import * as gamesService from '../services/games.service.js';
import { requestHint } from '../services/bot-hints.service.js';
import {
  NOT_SIGNED_IN,
  SIGNED_IN_ELSEWHERE,
  getPlayerLogFields,
  readPlayerSession,
  whyNotSignedIn,
  type PlayerSession,
} from '../services/players.service.js';
import { onSessionEnded, type SessionEndReason } from '../services/session-events.js';
import { buildPlayerView } from '../game/clock.js';
import type { Game, Player } from '../game/types.js';
import { recordRateLimited } from '../services/insights/live-metrics.js';
import { GameRooms, type Connection } from './game-rooms.js';
import { MessageRateLimiter, type MessageLimits } from './message-rate-limiter.js';
import { CLOSE_CODES, clientMessage, type ClientMessage, type ServerMessage } from './protocol.js';

const logger = rootLogger.child({ service: 'websocket' });

/** Connections are opened at WEBSOCKET_PATH/<gameId>. */
export const WEBSOCKET_PATH = '/ws/games';

/** Messages are small JSON objects; anything bigger is refused (the connection is closed). */
const MAX_MESSAGE_BYTES = 16 * 1024;

/**
 * Messages kept while the session is being checked (a database read since GitHub issue #131).
 * The page already shows the game from HTTP and may send a move before 'authenticated' arrives,
 * e.g. right after a reload; refusing it would undo that move on the page. A real page sends one
 * or two; more than this gets NOT_AUTHENTICATED, as before.
 */
const MAX_HELD_MESSAGES = 10;

/** The reason of a TOKEN_EXPIRED close, per way a session ended (the page shows it). */
const CLOSE_REASONS: Record<SessionEndReason, string> = {
  signed_out: 'Signed out',
  signed_in_elsewhere: 'Signed in on another device',
  expired: 'Session expired',
  banned: 'Account suspended',
  ended: 'Session ended',
};

/** How long a session ended on purpose is remembered for connections still checking theirs. */
const RECENTLY_ENDED_MS = 60_000;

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

  const wss = new WebSocketServer({
    server,
    maxPayload: MAX_MESSAGE_BYTES,
    verifyClient: ({ req }, done) => {
      // CSRF for WebSockets: the browser sends the session cookie with ANY page's connection
      // request, and CORS doesn't apply, so the page's origin is checked here.
      if (!isAllowedOrigin(req.headers.origin, req.headers.host)) {
        done(false, 403, 'Origin not allowed');
        return;
      }
      // Only /ws/games/<gameId>. Whether the game exists is checked after the session (a 404
      // here would tell anyone, logged in or not, which game ids exist).
      const gameId = readGameIdFromUrl(req.url);
      if (gameId === undefined) {
        done(false, 404, 'Not found');
        return;
      }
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
      heldMessages: [],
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
    // The app says its version in its User-Agent (GitHub issue #145); the WebView sends it here.
    const upgrade = findRequiredUpgrade(readAppClientFromUserAgent(req.headers['user-agent']));
    if (upgrade) {
      socket.close(CLOSE_CODES.UPGRADE_REQUIRED, upgrade.minVersion);
      return;
    }

    void connectToGame(connection, req.headers.cookie ?? '');
  });

  // ── Heartbeat ──────────────────────────────────────────────────────────────
  // A browser that loses its network (laptop closed, Wi-Fi gone) does not say goodbye; its
  // connection would look open forever. Every interval we ping each connection; one that did
  // not answer the PREVIOUS ping is dead and gets terminated (which triggers 'close' above).
  // A connection whose session's end time has passed has its session read again: closed if it
  // really ended, kept (with the new end time) if use renewed it meanwhile.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const connection of connections.values()) {
      if (!connection.isAlive) {
        connection.socket.terminate();
        continue;
      }
      // Not while its game is open: a player in a game may finish it (checked when it ends).
      if (isSessionPastItsEnd(connection, now) && !isInOpenGame(connection)) {
        void checkSessionAgain(connection);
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
    if (game.status === 'finished') {
      endRematchWindowIfPlayerLeft(game.gameId);
      // Sessions that ran out during the game (kept so it could be finished): read them again
      // now, after the result above, and close the connections whose session is really gone.
      const now = Date.now();
      for (const connection of room) {
        if (isSessionPastItsEnd(connection, now)) void checkSessionAgain(connection);
      }
    }
  });

  // ── A game left server memory: its connections have nothing left to do ────
  // The service emits this after the game's last update, so the pages see the final state
  // (e.g. rematch.nextGameId) before the close.
  const stopListeningToRemovals = onGameRemoved((gameId) => {
    for (const connection of rooms.connectionsIn(gameId)) {
      connection.socket.close(CLOSE_CODES.GAME_ENDED, 'Game ended');
    }
  });

  // ── A session ended: its connections close (services/session-events.ts) ──────
  const stopListeningToSessions = onSessionEnded(({ sessionId, reason }) => {
    if (reason !== 'expired') rememberEndedSession(sessionId, reason);
    closeConnectionsOfSession(sessionId, reason);
  });

  /**
   * Close every connection opened with this session, with TOKEN_EXPIRED and why (the reason
   * the page shows): "Signed out", "Signed in on another device", "Session ended". A session
   * that only ran out doesn't close a connection whose game is waiting or in play: the player
   * finishes it, and the session is read again when the game ends (onGameUpdated).
   */
  function closeConnectionsOfSession(sessionId: string, reason: SessionEndReason): void {
    for (const connection of connections.values()) {
      if (connection.session?.id !== sessionId) continue;
      if (reason === 'expired' && isInOpenGame(connection)) continue;
      closeForEndedSession(connection, reason);
    }
  }

  function closeForEndedSession(connection: Connection, reason: SessionEndReason): void {
    logger.info(`websocket closed: ${CLOSE_REASONS[reason].toLowerCase()}`, {
      ...getConnectionLogFields(connection),
      reason,
    });
    connection.socket.close(CLOSE_CODES.TOKEN_EXPIRED, CLOSE_REASONS[reason]);
  }

  /**
   * Sessions ended on purpose in the last minute (signed out, signed in elsewhere). A connection
   * whose session check was still reading the database when its session ended isn't in the
   * list closeConnectionsOfSession goes through yet: connectToGame looks here after the read.
   */
  const recentlyEnded = new Map<string, { reason: SessionEndReason; at: number }>();
  function rememberEndedSession(sessionId: string, reason: SessionEndReason): void {
    const now = Date.now();
    for (const [id, entry] of recentlyEnded) {
      if (now - entry.at > RECENTLY_ENDED_MS) recentlyEnded.delete(id);
    }
    recentlyEnded.set(sessionId, { reason, at: now });
  }

  // ── Incoming messages ──────────────────────────────────────────────────────
  function handleMessage(connection: Connection, data: RawData, isBinary: boolean): void {
    // Closing (e.g. just closed for too many messages): what is still arriving is ignored.
    if (connection.socket.readyState !== WebSocket.OPEN) return;

    // First, before any other work: junk and unauthenticated messages count too.
    if (!allowMessage(connection)) return;

    // The session and seat are still being checked: keep the message for then (connectToGame).
    if (!connection.player) {
      if (connection.heldMessages.length < MAX_HELD_MESSAGES) {
        connection.heldMessages.push({ data, isBinary });
        return;
      }
      send(connection, {
        type: 'error',
        code: 'NOT_AUTHENTICATED',
        message: "Wait for 'authenticated' before sending messages",
      });
      return;
    }

    runMessage(connection, connection.player, data, isBinary);
  }

  /** Parse a message from an accepted connection and run its game action. */
  function runMessage(connection: Connection, player: Player, data: RawData, isBinary: boolean) {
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

    if (message.data.type === 'request_hint') {
      void answerHint(connection, player);
      return;
    }
    try {
      runGameAction(player.playerId, connection.gameId, message.data);
    } catch (error) {
      sendActionError(connection, error, message.data.type);
    }
  }

  /**
   * A hint (bot games, #142) is searched by the engine, so it is answered later: 'hint' to this
   * connection only (the new count reached both players in 'game_state' just before), or an
   * 'error' (HINT_LIMIT_REACHED, HINT_NOT_AVAILABLE with details.retryable, …).
   */
  async function answerHint(connection: Connection, player: Player): Promise<void> {
    try {
      const hint = await requestHint(connection.gameId, player.playerId);
      if (connection.socket.readyState === WebSocket.OPEN)
        send(connection, { type: 'hint', ...hint });
    } catch (error) {
      if (connection.socket.readyState === WebSocket.OPEN) {
        sendActionError(connection, error, 'request_hint');
      }
    }
  }

  /** A refused action as an 'error' for this connection; a bug is logged and answered INTERNAL_ERROR. */
  function sendActionError(connection: Connection, error: unknown, type: ClientMessage['type']) {
    if (error instanceof AppError && error.isOperational) {
      send(connection, {
        type: 'error',
        code: error.code,
        message: error.message,
        ...(error.details !== undefined && { details: error.details }),
      });
      return;
    }
    logger.error('unhandled websocket error', {
      ...getConnectionLogFields(connection),
      err: error,
      type,
    });
    send(connection, { type: 'error', code: 'INTERNAL_ERROR', message: 'Internal server error' });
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
   * Check the session, the game and the seat; then put the connection in the game's room and
   * send the current state. The session is read from the database, not the 5-minute cookie
   * cache: a connection lives long, and one opened with a session that just ended elsewhere
   * must be refused.
   */
  async function connectToGame(connection: Connection, cookie: string): Promise<void> {
    let session: PlayerSession | undefined;
    try {
      session = await readPlayerSession({ cookie }, { fresh: true });
    } catch (error) {
      // E.g. the database can't be reached. Started with `void`: an error here would be an
      // unhandled rejection, which stops the server (server.ts) and every game on it. Only this
      // connection ends, with what it held; the page reconnects. (PR #163 review)
      logger.error('websocket session check failed', {
        ...getConnectionLogFields(connection),
        err: error,
      });
      connection.heldMessages = [];
      if (connection.socket.readyState === WebSocket.OPEN) {
        connection.socket.close(CLOSE_CODES.SERVER_ERROR, 'Try again');
      }
      return;
    }
    // Closed during the check (the browser left, or too many messages): nothing to do.
    if (connection.socket.readyState !== WebSocket.OPEN) return;
    if (!session) {
      if (whyNotSignedIn({ cookie }) === SIGNED_IN_ELSEWHERE) {
        connection.socket.close(CLOSE_CODES.TOKEN_EXPIRED, CLOSE_REASONS.signed_in_elsewhere);
      } else {
        connection.socket.close(CLOSE_CODES.AUTH_FAILED, NOT_SIGNED_IN.message);
      }
      return;
    }
    // Ended (signed out, signed in elsewhere) while the read above was running.
    const endedMeanwhile = recentlyEnded.get(session.sessionId);
    if (endedMeanwhile) {
      closeForEndedSession(connection, endedMeanwhile.reason);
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
    connection.session = {
      id: session.sessionId,
      expiresAt: session.expiresAt,
      cookie,
      checking: false,
    };
    send(connection, { type: 'authenticated', player: buildPlayerView(session.player) });

    const alreadySent = enterRoom(connection);
    if (!alreadySent) sendGameState(connection, game);
    send(connection, {
      type: 'opponent_presence',
      connected: isOpponentPresent(connection.gameId, session.player.playerId),
    });

    // What the page sent meanwhile, in order, now that the state above went first. (A refused
    // connection returned earlier and closed; its held messages go with it.)
    const held = connection.heldMessages;
    connection.heldMessages = [];
    for (const { data, isBinary } of held) {
      if (connection.socket.readyState !== WebSocket.OPEN) break;
      runMessage(connection, session.player, data, isBinary);
    }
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

  /**
   * The session's end time has passed (GitHub issues #2, #131): read it again. Use renews a
   * session (a page's HTTP calls), so it may still be good, with a later end time; otherwise
   * the connection closes with TOKEN_EXPIRED. A session that ended early (sign-out) has
   * already closed its connections through the session hook.
   */
  async function checkSessionAgain(connection: Connection): Promise<void> {
    const current = connection.session;
    if (!current) return;
    current.checking = true;
    try {
      const session = await readPlayerSession({ cookie: current.cookie }, { fresh: true });
      if (connection.socket.readyState !== WebSocket.OPEN) return;
      if (session?.sessionId === current.id) {
        current.expiresAt = session.expiresAt;
        return;
      }
      logger.info('websocket closed: session expired', getConnectionLogFields(connection));
      connection.socket.close(CLOSE_CODES.TOKEN_EXPIRED, 'Session expired');
    } catch (error) {
      // E.g. the database can't be reached: the connection stays, the next heartbeat tries again.
      logger.warn('websocket session check failed', {
        ...getConnectionLogFields(connection),
        err: error,
      });
    } finally {
      current.checking = false;
    }
  }

  /** The connection's session has passed its end time, and isn't being read again already. */
  function isSessionPastItsEnd(connection: Connection, now: number): boolean {
    const { session } = connection;
    return session !== undefined && !session.checking && now >= session.expiresAt;
  }

  /**
   * Whether the connection's game is waiting for its opponent or being played. A session that
   * runs out meanwhile doesn't close the connection: a player in a game may finish it. Sign-out
   * still closes it at once. (PR #163 review)
   */
  function isInOpenGame(connection: Connection): boolean {
    const status = gamesService.findGame(connection.gameId)?.status;
    return status === 'waiting' || status === 'active';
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
      case 'takeback':
        gamesService.takeback(gameId, playerId);
        return;
      case 'request_hint':
        return; // asynchronous: answerHint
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
