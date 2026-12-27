/**
 * The WebSocket server: real-time connection between the players' browsers and the server.
 *
 * It shares the HTTP server's port. One connection = one user in one game (GitHub issue #86): a
 * player in their seat, or a spectator of a public game (GitHub issue #201). The browser connects
 * to /ws/games/<gameId> (ws://localhost:3000/ws/games/<gameId>) either way.
 *
 * Life of a connection:
 *   1. browser connects; the connection request carries the session cookie and an Origin
 *      header. A page from a site that isn't allowed is refused (HTTP 403), and a URL that isn't
 *      /ws/games/<well-formed game id> too (HTTP 404); no connection either way.
 *   2. the server checks, in order:
 *        the session   (better-auth's, read from the database: none, expired or ended → closed
 *                       with AUTH_FAILED; sign in again)
 *        the game      (not in memory → closed with GAME_NOT_FOUND; a finished game isn't in
 *                       memory: it is read only from the database, GitHub issue #177)
 *        the role      one of its players → a player; anyone else → a spectator of a public game
 *                       (GitHub issue #201), or closed with GAME_PRIVATE for a private one, or
 *                       with SPECTATORS_FULL once MAX_SPECTATORS_PER_GAME people watch it
 *        the limit     (too many connections → closed with TOO_MANY_REQUESTS; spectators' count)
 *      then sends 'authenticated', 'game_state' and, to a player, 'opponent_presence'; nothing to
 *      send first.
 *      Messages that arrive during the check (up to MAX_HELD_MESSAGES) are held and handled
 *      after that, in order; a refused connection drops them
 *   3. from then on the server pushes 'game_state' whenever the game changes, 'opponent_presence'
 *      to players when the opponent connects or disconnects, and 'spectators' when the number
 *      watching changes (at most every SPECTATOR_COUNT_INTERVAL_MS)
 *   4. a player's browser sends game actions (move, resign, draw offers, takeback, hint), all on
 *      this game; a spectator's get NOT_A_PLAYER. A spectator who takes the empty seat (HTTP join)
 *      becomes a player on this same connection: there is never a second socket for the switch
 *   5. it ends when:
 *        the game leaves server memory (it ended, or a waiting game was cancelled or removed)
 *        → closed with GAME_ENDED, after the last 'game_state' (the result)
 *        its session is signed out: "Log out" on that device, or a sign-in on another device
 *        (one device per account, auth.ts) → closed at once with SESSION_ENDED, reason
 *        "Signed out" / "Signed in on another device" (services/session-events.ts). The new
 *        device opens the running game and plays on
 *        its session runs out: this never closes it. Every connection belongs to a waiting or
 *        active game (a finished game leaves memory at once, GitHub issue #177), and a player
 *        in a game may finish it; the connection closes with GAME_ENDED when the game ends.
 *        So there is no "read the session again" step for connections (it was removed with
 *        #177: no connection outlives its game any more)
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
import { getClientIp } from '../lib/client-ip.js';
import { AppError, buildFieldIssues, type FieldIssue } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import {
  emitGameUpdated,
  onGameRemoved,
  onGameUpdated,
  onSeatTaken,
} from '../services/game-events.js';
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
import { getSpectatorCount, setSpectatorCount } from '../services/spectator-counts.js';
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

/**
 * The ways a session ends that close its connections at once. 'expired' isn't one: a session
 * that runs out never closes a game connection (see the header, GitHub issue #177).
 */
type ClosingReason = Exclude<SessionEndReason, 'expired'>;

/** The reason of a SESSION_ENDED close, per way a session ended (the page shows it). */
const CLOSE_REASONS: Record<ClosingReason, string> = {
  signed_out: 'Signed out',
  signed_in_elsewhere: 'Signed in on another device',
  banned: 'Account suspended',
  account_deleted: 'Account deleted',
  ended: 'Session ended',
};

/** The reason sent with PLAYING_ANOTHER_GAME (4431, #175). */
const PLAYING_ANOTHER_GAME_REASON = 'You are playing another game';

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
  /**
   * The 'spectators' count goes out at most this often per game (GitHub issue #201), so a crowd
   * arriving at once doesn't flood the players. Default 2 seconds; 0 sends every change at once.
   */
  spectatorCountIntervalMs?: number;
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
  for (const { player, role } of openConnections) {
    if (player && role === 'player') players.add(player.playerId);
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
  const spectatorCountIntervalMs = options.spectatorCountIntervalMs ?? 2_000;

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
      ip: getClientIp(req, env.TRUST_PROXY_HOPS),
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
  // Sessions aren't read again here: every connection's game is waiting or active, and a
  // session that runs out doesn't end a game connection (GitHub issue #177; see the header).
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
    // A spectator who just took the empty seat (HTTP join) plays on this same connection (#201).
    promoteSeatedSpectators(game);
    // E.g. the opponent just joined over HTTP and has not connected yet: their reconnect
    // countdown starts now. The state sent below includes it.
    syncPresenceOf(game);
    const room = rooms.connectionsIn(game.gameId);
    for (const connection of room) {
      sendGameState(connection, game);
    }
  });

  // ── A player took a seat: they stop watching other games (one game per player, #175) ──
  // Their connections to the game they took a seat in stay: a spectator who took the empty seat
  // plays on that connection (promoteSeatedSpectators).
  const stopListeningToSeats = onSeatTaken(({ gameId, playerId }) => {
    for (const connection of connections.values()) {
      if (connection.role !== 'spectator' || connection.player?.playerId !== playerId) continue;
      if (connection.gameId === gameId) continue;
      logger.info('spectator closed: took a seat in another game', {
        ...getConnectionLogFields(connection),
        seatGameId: gameId,
      });
      connection.socket.close(CLOSE_CODES.PLAYING_ANOTHER_GAME, PLAYING_ANOTHER_GAME_REASON);
    }
  });

  // ── A game left server memory: its connections have nothing left to do ────
  // The service emits this after the game's last update, so the pages see the final state
  // (e.g. the result) before the close.
  const stopListeningToRemovals = onGameRemoved((gameId) => {
    for (const connection of rooms.connectionsIn(gameId)) {
      connection.socket.close(CLOSE_CODES.GAME_ENDED, 'Game ended');
    }
    forgetSpectatorCount(gameId);
  });

  // ── A session ended: its connections close (services/session-events.ts) ──────
  // A session that only ran out closes nothing: its player finishes the game (see the header).
  const stopListeningToSessions = onSessionEnded(({ sessionId, reason }) => {
    if (reason === 'expired') return;
    rememberEndedSession(sessionId, reason);
    closeConnectionsOfSession(sessionId, reason);
  });

  /**
   * Close every connection opened with this session, with SESSION_ENDED and why (the reason
   * the page shows): "Signed out", "Signed in on another device", "Account suspended",
   * "Session ended".
   */
  function closeConnectionsOfSession(sessionId: string, reason: ClosingReason): void {
    for (const connection of connections.values()) {
      if (connection.session?.id === sessionId) closeForEndedSession(connection, reason);
    }
  }

  function closeForEndedSession(connection: Connection, reason: ClosingReason): void {
    logger.info(`websocket closed: ${CLOSE_REASONS[reason].toLowerCase()}`, {
      ...getConnectionLogFields(connection),
      reason,
    });
    connection.socket.close(CLOSE_CODES.SESSION_ENDED, CLOSE_REASONS[reason]);
  }

  /**
   * Sessions ended on purpose in the last minute (signed out, signed in elsewhere). A connection
   * whose session check was still reading the database when its session ended isn't in the
   * list closeConnectionsOfSession goes through yet: connectToGame looks here after the read.
   */
  const recentlyEnded = new Map<string, { reason: ClosingReason; at: number }>();
  function rememberEndedSession(sessionId: string, reason: ClosingReason): void {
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

    // A spectator watches (#201): no action of theirs reaches the game, hints included.
    if (connection.role !== 'player') {
      send(connection, {
        type: 'error',
        code: 'NOT_A_PLAYER',
        message: 'You are watching this game: only its players can play',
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
        connection.socket.close(CLOSE_CODES.SESSION_ENDED, CLOSE_REASONS.signed_in_elsewhere);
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

    const access = findAccess(connection, session.player.playerId);
    if (!access) return; // closed with GAME_NOT_FOUND or GAME_PRIVATE
    const { game, role } = access;
    if (role === 'spectator' && !hasRoomToWatch(game.gameId, session.player.playerId)) {
      logger.warn('spectator refused: too many spectators', {
        ...getConnectionLogFields(connection),
        limit: env.MAX_SPECTATORS_PER_GAME,
        ...getPlayerLogFields(session.player),
      });
      connection.socket.close(CLOSE_CODES.SPECTATORS_FULL, 'Too many spectators');
      return;
    }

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
    connection.session = { id: session.sessionId };
    connection.role = role;
    send(connection, { type: 'authenticated', player: buildPlayerView(session.player) });

    const alreadySent = enterRoom(connection);
    if (!alreadySent) sendGameState(connection, game);
    if (role === 'player') {
      send(connection, {
        type: 'opponent_presence',
        connected: isOpponentPresent(connection.gameId, session.player.playerId),
      });
    } else {
      logger.info('spectator connected', getConnectionLogFields(connection));
    }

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
   * The connection's game and this user's role in it: a player, or a spectator of a public game
   * (GitHub issue #201). Otherwise the connection is closed, with GAME_PRIVATE (a private game:
   * not theirs to watch) or GAME_NOT_FOUND (no such game), and undefined is returned.
   */
  function findAccess(
    connection: Connection,
    playerId: string,
  ): { game: Game; role: 'player' | 'spectator' } | undefined {
    try {
      return gamesService.verifyConnectAllowed(connection.gameId, playerId);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      if (error.code === 'GAME_PRIVATE') {
        logger.info('spectator refused: private game', getConnectionLogFields(connection));
        connection.socket.close(CLOSE_CODES.GAME_PRIVATE, 'This game is private');
      } else if (error.code === 'GAME_IN_PROGRESS') {
        logger.info('spectator refused: playing another game', getConnectionLogFields(connection));
        connection.socket.close(CLOSE_CODES.PLAYING_ANOTHER_GAME, PLAYING_ANOTHER_GAME_REASON);
      } else {
        connection.socket.close(CLOSE_CODES.GAME_NOT_FOUND, 'Game not found');
      }
      return undefined;
    }
  }

  /**
   * May this user watch the game? Yes if fewer than MAX_SPECTATORS_PER_GAME people watch it, or
   * if they already do (another tab adds no one).
   */
  function hasRoomToWatch(gameId: string, playerId: string): boolean {
    const watching = rooms.spectatorIdsIn(gameId);
    return watching.has(playerId) || watching.size < env.MAX_SPECTATORS_PER_GAME;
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
    if (connection.role === 'spectator') {
      // Watching changes no presence and no deadline: only the count (#201).
      rooms.enter(connection);
      updateSpectatorCount(gameId);
      return false;
    }
    const wasPresent = rooms.hasPlayer(gameId, playerId);
    rooms.enter(connection);
    if (!wasPresent) tellOpponent(gameId, playerId, true);
    return syncPresenceAndTell(gameId);
  }

  function leaveRoom(connection: Connection): void {
    if (!rooms.leave(connection)) return; // never entered (refused while connecting)
    const { gameId } = connection;
    const playerId = connection.player!.playerId;
    if (connection.role === 'spectator') {
      logger.info('spectator left', getConnectionLogFields(connection));
      updateSpectatorCount(gameId);
      return;
    }
    if (!rooms.hasPlayer(gameId, playerId)) tellOpponent(gameId, playerId, false);
    syncPresenceAndTell(gameId);
  }

  /**
   * After a game update: every spectator connection whose user now has a seat in the game (they
   * took the empty seat over HTTP) becomes a player's, on the same connection (GitHub issue #201).
   * Their opponent hears they are here, and they hear whether the opponent is; the 'game_state'
   * sent next carries their colour.
   */
  function promoteSeatedSpectators(game: Game): void {
    const promoted = new Set<string>();
    for (const connection of rooms.connectionsIn(game.gameId)) {
      const playerId = connection.player?.playerId;
      if (connection.role !== 'spectator' || !playerId) continue;
      if (!gamesService.getColorOf(game, playerId)) continue;
      connection.role = 'player';
      promoted.add(playerId);
      logger.info('spectator took the seat', getConnectionLogFields(connection));
    }
    for (const playerId of promoted) {
      tellOpponent(game.gameId, playerId, true);
      for (const connection of rooms.connectionsIn(game.gameId)) {
        if (connection.player?.playerId === playerId) {
          send(connection, {
            type: 'opponent_presence',
            connected: isOpponentPresent(game.gameId, playerId),
          });
        }
      }
    }
    if (promoted.size > 0) updateSpectatorCount(game.gameId);
  }

  /**
   * Which players of this game have at least one connection in its room. The bot never has one:
   * syncPresence counts it as present for the reconnect rule.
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
    // No game: it left memory (e.g. it just ended).
    if (!game || !syncPresenceOf(game)) return false;
    emitGameUpdated(game);
    return true;
  }

  /** Tell the other player (never a spectator) that this player connected or left. */
  function tellOpponent(gameId: string, playerId: string, connected: boolean): void {
    for (const other of rooms.connectionsIn(gameId)) {
      if (other.role === 'player' && other.player?.playerId !== playerId)
        send(other, { type: 'opponent_presence', connected });
    }
  }

  /** Whether the other player has a connection in the room (spectators don't count, #201). */
  function isOpponentPresent(gameId: string, playerId: string): boolean {
    // The bot never connects, and is always there (#60).
    if (gamesService.findGame(gameId)?.bot) return true;
    return rooms
      .connectionsIn(gameId)
      .some((c) => c.role === 'player' && c.player?.playerId !== playerId);
  }

  // ── The spectator count (#201) ────────────────────────────────────────────
  // Kept in services/spectator-counts.ts (every game view carries it) and sent as 'spectators'
  // to everyone in the game when it changes: at once, then at most every
  // spectatorCountIntervalMs, so a crowd arriving together is one or two messages.
  const countTimers = new Map<string, NodeJS.Timeout>();
  const countChangedMeanwhile = new Set<string>();
  const lastSentCount = new Map<string, number>();

  function updateSpectatorCount(gameId: string): void {
    setSpectatorCount(gameId, rooms.spectatorIdsIn(gameId).size);
    if (countTimers.has(gameId)) {
      countChangedMeanwhile.add(gameId);
      return;
    }
    sendSpectatorCount(gameId);
    if (spectatorCountIntervalMs <= 0) return;
    const timer = setTimeout(() => {
      countTimers.delete(gameId);
      if (countChangedMeanwhile.delete(gameId)) updateSpectatorCount(gameId);
    }, spectatorCountIntervalMs);
    timer.unref();
    countTimers.set(gameId, timer);
  }

  function sendSpectatorCount(gameId: string): void {
    const count = getSpectatorCount(gameId);
    if ((lastSentCount.get(gameId) ?? 0) === count) return;
    lastSentCount.set(gameId, count);
    for (const connection of rooms.connectionsIn(gameId)) {
      send(connection, { type: 'spectators', count });
    }
  }

  function forgetSpectatorCount(gameId: string): void {
    clearTimeout(countTimers.get(gameId));
    countTimers.delete(gameId);
    countChangedMeanwhile.delete(gameId);
    lastSentCount.delete(gameId);
    setSpectatorCount(gameId, 0);
  }

  // ── Outgoing messages ──────────────────────────────────────────────────────
  function sendGameState(connection: Connection, game: Game): void {
    if (connection.role === 'spectator') {
      send(connection, {
        type: 'game_state',
        game: gamesService.getGameView(game),
        role: 'spectator',
        yourColor: null,
      });
      return;
    }
    const yourColor =
      connection.player && gamesService.getColorOf(game, connection.player.playerId);
    if (yourColor) {
      send(connection, {
        type: 'game_state',
        game: gamesService.getGameView(game),
        role: 'player',
        yourColor,
      });
    }
  }

  return {
    close() {
      clearInterval(heartbeat);
      for (const timer of countTimers.values()) clearTimeout(timer);
      countTimers.clear();
      stopListening();
      stopListeningToRemovals();
      stopListeningToSeats();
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
    ip: connection.ip,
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
