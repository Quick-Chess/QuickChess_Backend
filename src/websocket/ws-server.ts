/**
 * The WebSocket server: real-time connection between the players' browsers and the server.
 *
 * It shares the HTTP server's port. One connection = one user in one game (GitHub issue #86): a
 * player in their seat, or a spectator of a public game (GitHub issue #201). The browser connects
 * to /ws/games/<gameId> (ws://localhost:3000/ws/games/<gameId>) either way.
 *
 * Its one in-memory map is `connectionsBySocket` (GitHub issue #220): every open connection. A
 * game's connections, a user's connections and the admin's numbers are all read from it.
 *
 * Life of a connection:
 *   1. browser connects; the connection request carries the session cookie and an Origin
 *      header. A page from a site that isn't allowed is refused (HTTP 403), and a URL that isn't
 *      /ws/games/<well-formed game id> too (HTTP 404); no connection either way.
 *   2. the server checks, in order:
 *        the session   (better-auth's, read from the database: none, expired or ended → closed
 *                       with AUTH_FAILED, or SESSION_ENDED when a sign-in on another device
 *                       ended it; sign in again)
 *        the game      (not in memory → closed with GAME_NOT_FOUND; a finished game isn't in
 *                       memory: it is read only from the database, GitHub issue #177)
 *        the role      one of its players → a player; anyone else → a spectator of a public game
 *                       (GitHub issue #201), or closed with GAME_PRIVATE for a private one, or
 *                       with SPECTATORS_FULL once MAX_SPECTATORS_PER_GAME people watch it
 *        the limit     (too many connections → closed with TOO_MANY_REQUESTS)
 *      then takes the game over from this user's older connection to it, if any (another device
 *      or tab: closed with GAME_OPENED_ELSEWHERE, #220), and sends 'authenticated',
 *      'game_state', 'presence' and, to a player, 'opponent_presence'.
 *      Messages that arrive during the check (up to MAX_HELD_MESSAGES) are held and handled
 *      after that, in order; a refused connection drops them
 *   3. from then on every change reaches everyone in the game, players and spectators alike
 *      (#220): 'game_state' whenever the game changes, 'presence' (and to players
 *      'opponent_presence') when a player connects or leaves, and 'spectators' each time the
 *      number watching changes
 *   4. a player's browser sends game actions (move, resign, draw offers, takeback, hint), all on
 *      this game; a spectator's get NOT_A_PLAYER. A spectator who takes the empty seat (HTTP join)
 *      becomes a player on this same connection: there is never a second socket for the switch
 *   5. it ends when:
 *        the game leaves server memory (it ended, or a waiting game was cancelled or removed)
 *        → closed with GAME_ENDED, after the last 'game_state' (the result)
 *        the same user opens the game again elsewhere → closed with GAME_OPENED_ELSEWHERE
 *        the browser leaves, or stops answering pings (heartbeat)
 *      Nothing that happens to the session closes it (#220): not running out, not signing out,
 *      not a sign-in on another device, not a ban. The player finishes the game; a reconnect is
 *      checked again and refused if the session is gone (a banned player who can't reconnect
 *      loses by the disconnect rule).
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
import { randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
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
  onGameSaved,
  onGameUpdated,
  onSeatTaken,
} from '../services/game-events.js';
import {
  gameManager,
  getColorOf,
  getGameView,
  type SocketAccess,
} from '../services/game-manager.js';
import { requestHint } from '../services/bot-hints.service.js';
import {
  NOT_SIGNED_IN,
  SIGNED_IN_ELSEWHERE,
  getPlayerLogFields,
  readPlayerSession,
  whyNotSignedIn,
  type PlayerSession,
} from '../services/players.service.js';
import { buildPlayerView } from '../game/clock.js';
import type { Color, Game, Player } from '../game/types.js';
import { recordRateLimited } from '../services/insights/live-metrics.js';
import {
  audienceOf,
  connectionsBySocket,
  connectionsIn,
  hasConnection,
  type Connection,
  type ConnectionRole,
} from './connections.js';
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

/** The reason of a SESSION_ENDED close when connecting (the page shows it on the login screen). */
const SIGNED_IN_ELSEWHERE_REASON = 'Signed in on another device';

/** The reason sent with PLAYING_ANOTHER_GAME (4431, #175). */
const PLAYING_ANOTHER_GAME_REASON = 'You are playing another game';

/** The reason sent with GAME_OPENED_ELSEWHERE (4410, #220). */
const GAME_OPENED_ELSEWHERE_REASON = 'Game opened on another device';
/** To someone whose offered seat went to another player first (#222). */
const SEAT_TAKEN_MESSAGE = 'Someone just took the seat';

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

/** Start accepting WebSocket connections on the given HTTP server. */
export function attachWebSocketServer(
  server: Server,
  options: WebSocketServerOptions = {},
): WebSocketServerHandle {
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 10_000;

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
      if (readGameIdFromUrl(req.url) === undefined) {
        done(false, 404, 'Not found');
        return;
      }
      done(true);
    },
  });

  wss.on('connection', (socket, req) => {
    // Read again from the same URL verifyClient accepted.
    const gameId = readGameIdFromUrl(req.url);
    // Can't happen: every request reaching here passed verifyClient.
    if (gameId === undefined) {
      socket.terminate();
      return;
    }
    const connection: Connection = {
      id: randomBytes(4).toString('hex'),
      socket,
      gameId,
      ip: getClientIp(req, env.TRUST_PROXY_HOPS),
      isAlive: true,
      heldMessages: [],
      rateLimiter: new MessageRateLimiter(MESSAGE_LIMITS, Date.now()),
    };
    connectionsBySocket.set(socket, connection);

    socket.on('pong', () => {
      connection.isAlive = true;
    });

    socket.on('message', (data, isBinary) => {
      handleMessage(connection, data, isBinary);
    });

    socket.on('close', () => {
      connectionsBySocket.delete(socket);
      leaveGame(connection); // tells everyone if this was the player's last connection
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
  // The pings also keep a quiet connection open through nginx, which closes one that carries
  // nothing for a minute. Sessions aren't read again here (#220; see the header).
  const heartbeat = setInterval(() => {
    // This server's sockets (the map is shared by every server in the process, e.g. in tests).
    for (const socket of wss.clients) {
      const connection = connectionsBySocket.get(socket);
      if (!connection) continue;
      if (!connection.isAlive) {
        socket.terminate();
        continue;
      }
      connection.isAlive = false;
      socket.ping();
    }
  }, heartbeatIntervalMs);
  heartbeat.unref();

  // ── Push game changes to everyone in the game ──────────────────────────────
  const stopListening = onGameUpdated((game) => {
    // Whoever just took the empty seat ('join', #222) plays on this same connection (#201).
    promoteSeated(game);
    syncPresenceOf(game);
    for (const connection of audienceOf(game.gameId)) {
      sendGameState(connection, game);
    }
    // Visitors who were offered the seat: once someone else took it, the offer changes (#222).
    for (const connection of connectionsIn(game.gameId)) {
      if (
        connection.role === 'visitor' &&
        connection.offer === 'join' &&
        game.status !== 'waiting'
      ) {
        offerWatchInstead(connection, game);
      }
    }
  });

  // ── A player took a seat: they stop watching other games (one game per player, #175) ──
  // Their connection to the game they took a seat in stays: a spectator or visitor who took the
  // empty seat plays on that connection (promoteSeated). Visiting another game ends too (#222).
  const stopListeningToSeats = onSeatTaken(({ gameId, playerId }) => {
    for (const connection of connectionsBySocket.values()) {
      if (connection.role === 'player' || !connection.role) continue;
      if (connection.player?.playerId !== playerId) continue;
      if (connection.gameId === gameId) continue;
      logger.info('spectator closed: took a seat in another game', {
        ...getConnectionLogFields(connection),
        seatGameId: gameId,
      });
      connection.socket.close(CLOSE_CODES.PLAYING_ANOTHER_GAME, PLAYING_ANOTHER_GAME_REASON);
    }
  });

  // ── A finished game was saved (or not): its players are told (#221) ───────
  // After the result and before the close (GAME_ENDED). Spectators have no past games to look in.
  const stopListeningToSaves = onGameSaved(({ gameId, saved }) => {
    for (const connection of connectionsIn(gameId)) {
      if (connection.role === 'player') send(connection, { type: 'game_saved', saved });
    }
  });

  // ── A game left server memory: its connections have nothing left to do ────
  // The service emits this after the game's last update, so the pages see the final state
  // (e.g. the result) before the close.
  const stopListeningToRemovals = onGameRemoved((gameId) => {
    for (const connection of connectionsIn(gameId)) {
      connection.socket.close(CLOSE_CODES.GAME_ENDED, 'Game ended');
    }
  });

  // ── Incoming messages ──────────────────────────────────────────────────────
  function handleMessage(connection: Connection, data: RawData, isBinary: boolean): void {
    // Closing (e.g. just closed for too many messages, or taken over): what is still arriving
    // is ignored.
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

    // Answers to an offer (#222).
    if (message.data.type === 'join') {
      joinSeat(connection, player);
      return;
    }
    if (message.data.type === 'watch') {
      watchGame(connection, player);
      return;
    }
    // A spectator watches (#201), a visitor hasn't joined (#222): no action of theirs reaches the
    // game, hints included.
    if (connection.role !== 'player') {
      send(connection, {
        type: 'error',
        code: 'NOT_A_PLAYER',
        message:
          connection.role === 'spectator'
            ? 'You are watching this game: only its players can play'
            : 'You are not in this game: join it first',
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
   * Check the session, the game and the seat; then take the game over from this user's older
   * connection to it, if any, and send the current state. The session is read from the
   * database, not the 5-minute cookie cache: a connection lives long, and one opened with a
   * session that just ended elsewhere must be refused. This is the only session check (#220).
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
        connection.socket.close(CLOSE_CODES.SESSION_ENDED, SIGNED_IN_ELSEWHERE_REASON);
      } else {
        connection.socket.close(CLOSE_CODES.AUTH_FAILED, NOT_SIGNED_IN.message);
      }
      return;
    }

    const { player } = session;
    const access = findAccess(connection, player.playerId);
    if (!access) return; // closed with GAME_NOT_FOUND, GAME_PRIVATE or PLAYING_ANOTHER_GAME
    const { game } = access;

    // This user's older connection to this game (another device or tab) is taken over below,
    // so it doesn't count against the limit.
    const takenOver = connectionsIn(game.gameId).filter(
      (c) => c.player?.playerId === player.playerId,
    );
    // Someone who watches it already goes on watching here, as the same spectator (a takeover
    // changes no count, #220); anyone else not in the game is a visitor with an offer (#222).
    const role: ConnectionRole =
      access.role === 'visitor' && takenOver.some((c) => c.role === 'spectator')
        ? 'spectator'
        : access.role;
    if (
      countConnectionsOf(player.playerId) - takenOver.length >=
      env.WS_MAX_CONNECTIONS_PER_PLAYER
    ) {
      logger.warn('websocket refused: too many connections', {
        ...getConnectionLogFields(connection),
        limit: env.WS_MAX_CONNECTIONS_PER_PLAYER,
        ...getPlayerLogFields(player),
      });
      recordRateLimited();
      connection.socket.close(CLOSE_CODES.TOO_MANY_REQUESTS, 'Too many connections');
      return;
    }

    const wasPresent = role === 'player' && hasConnection(game.gameId, player.playerId, 'player');
    connection.player = player;
    connection.role = role;
    if (role === 'visitor' && access.role === 'visitor') connection.offer = access.offer;
    // Takeover (#220): the new connection is in the game before the old one closes, so the user
    // never counts as gone: no disconnect countdown, no presence change, the same spectator.
    for (const old of takenOver) {
      logger.info('websocket closed: game opened on another device', {
        ...getConnectionLogFields(old),
        newConn: connection.id,
      });
      old.socket.close(CLOSE_CODES.GAME_OPENED_ELSEWHERE, GAME_OPENED_ELSEWHERE_REASON);
    }
    send(connection, { type: 'authenticated', player: buildPlayerView(player) });

    if (role === 'visitor') {
      // Nothing of the game until they answer (#222).
      sendOffer(connection, access);
      logger.info('visitor connected', {
        ...getConnectionLogFields(connection),
        offer: connection.offer,
      });
    } else {
      admit(connection, game, wasPresent);
    }

    // What the page sent meanwhile, in order, now that the state above went first. (A refused
    // connection returned earlier and closed; its held messages go with it.)
    const held = connection.heldMessages;
    connection.heldMessages = [];
    for (const { data, isBinary } of held) {
      if (connection.socket.readyState !== WebSocket.OPEN) break;
      runMessage(connection, player, data, isBinary);
    }
  }

  /** A visitor's offer (#222): the empty seat of a waiting game, or watching a public one. */
  function sendOffer(connection: Connection, access: SocketAccess): void {
    if (access.role !== 'visitor') return;
    if (access.offer === 'join') {
      send(connection, { type: 'seat_available', canWatch: access.canWatch });
    } else {
      send(connection, { type: 'seat_taken' });
    }
  }

  /** A player or spectator is in: the game's state, who is here, and to a player their opponent. */
  function admit(connection: Connection, game: Game, wasPresent: boolean): void {
    const player = connection.player!;
    const { role } = connection;
    const alreadySent = enterGame(connection, game, wasPresent);
    if (!alreadySent) sendGameState(connection, game);
    send(connection, { type: 'presence', ...getPresentPlayers(game) });
    if (role === 'player') {
      send(connection, {
        type: 'opponent_presence',
        connected: isOpponentPresent(game, player.playerId),
      });
    } else {
      logger.info('spectator connected', getConnectionLogFields(connection));
    }
  }

  /**
   * The connection's game and this user's role in it: a player, or a spectator of a public game
   * (GitHub issue #201). Otherwise the connection is closed, with GAME_PRIVATE (a private game:
   * not theirs to watch), PLAYING_ANOTHER_GAME (they have a game of their own) or GAME_NOT_FOUND
   * (no such game), and undefined is returned.
   */
  function findAccess(connection: Connection, playerId: string): SocketAccess | undefined {
    try {
      return gameManager.getSocketAccess(connection.gameId, playerId);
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
   * if they already do (opening it again takes over, adding no one).
   */
  function hasRoomToWatch(game: Game, playerId: string): boolean {
    return game.spectators.has(playerId) || game.spectators.size < env.MAX_SPECTATORS_PER_GAME;
  }

  /** Open, accepted connections of this player (at most one per game). */
  function countConnectionsOf(playerId: string): number {
    let count = 0;
    for (const connection of connectionsBySocket.values()) {
      if (connection.role && connection.player?.playerId === playerId) count++;
    }
    return count;
  }

  /**
   * A game action on the connection's game. The service throws an AppError (GAME_NOT_FOUND,
   * NOT_YOUR_TURN, ILLEGAL_MOVE, NO_DRAW_OFFER, DRAW_TOO_EARLY, …), which handleMessage turns
   * into an 'error' message for this connection only. On success the service emits a game
   * update, which reaches every connection in the game (this one included).
   */
  function runGameAction(playerId: string, gameId: string, message: ClientMessage): void {
    switch (message.type) {
      case 'move': {
        const { from, to, promotion } = message;
        gameManager.makeMove(gameId, playerId, { from, to, ...(promotion && { promotion }) });
        return;
      }
      case 'resign':
        gameManager.resign(gameId, playerId);
        return;
      case 'offer_draw':
        gameManager.offerDraw(gameId, playerId);
        return;
      case 'accept_draw':
        gameManager.acceptDraw(gameId, playerId);
        return;
      case 'decline_draw':
        gameManager.declineDraw(gameId, playerId);
        return;
      case 'takeback':
        gameManager.takeback(gameId, playerId);
        return;
      case 'request_hint':
        return; // asynchronous: answerHint
      case 'join':
      case 'watch':
        return; // answers to an offer: joinSeat, watchGame
    }
  }

  // ── Answers to an offer: join or watch (GitHub issue #222) ──────────────────

  /**
   * 'join': take the empty seat (gameManager.joinAsPlayer), from a visitor offered it or a
   * spectator of the waiting public game. On success the game starts, and the update makes this
   * connection a player's (promoteSeated). Someone faster → 'error' GAME_FULL; a visitor is then
   * offered to watch (public) or closed (private), a spectator keeps watching. A game of their
   * own meanwhile (another tab) → closed with PLAYING_ANOTHER_GAME.
   */
  function joinSeat(connection: Connection, player: Player): void {
    if (connection.role === 'player') return; // already in it: nothing to do
    if (connection.role === 'visitor' && connection.offer !== 'join') {
      // The seat went while this was on its way ('seat_taken' or the close was already sent).
      send(connection, { type: 'error', code: 'GAME_FULL', message: SEAT_TAKEN_MESSAGE });
      return;
    }
    try {
      gameManager.joinAsPlayer(connection.gameId, player);
    } catch (error) {
      if (error instanceof AppError && error.code === 'GAME_IN_PROGRESS') {
        logger.info('join refused: playing another game', getConnectionLogFields(connection));
        connection.socket.close(CLOSE_CODES.PLAYING_ANOTHER_GAME, PLAYING_ANOTHER_GAME_REASON);
        return;
      }
      sendActionError(connection, error, 'join');
    }
  }

  /**
   * 'watch': a visitor of a public game becomes a spectator: 'game_state', 'presence' and every
   * change from then on. Refused: a private game ('error' GAME_PRIVATE), no room
   * (SPECTATORS_FULL), a game of their own (PLAYING_ANOTHER_GAME). Already watching: nothing.
   */
  function watchGame(connection: Connection, player: Player): void {
    if (connection.role === 'spectator') return;
    if (connection.role === 'player') {
      send(connection, {
        type: 'error',
        code: 'ALREADY_A_PLAYER',
        message: 'You play this game',
      });
      return;
    }
    let game: Game;
    try {
      game = gameManager.requireWatchable(connection.gameId, player.playerId);
    } catch (error) {
      if (error instanceof AppError && error.code === 'GAME_IN_PROGRESS') {
        connection.socket.close(CLOSE_CODES.PLAYING_ANOTHER_GAME, PLAYING_ANOTHER_GAME_REASON);
        return;
      }
      sendActionError(connection, error, 'watch');
      return;
    }
    if (!hasRoomToWatch(game, player.playerId)) {
      refuseTooManySpectators(connection, player);
      return;
    }
    connection.role = 'spectator';
    connection.offer = undefined;
    enterGame(connection, game, false);
    sendGameState(connection, game);
    send(connection, { type: 'presence', ...getPresentPlayers(game) });
    logger.info('spectator connected', getConnectionLogFields(connection));
  }

  /**
   * The seat a visitor was offered went to someone else (#222): a public game may be watched
   * ('seat_taken'); a private one has nothing left for them ('error' GAME_FULL, then closed with
   * GAME_PRIVATE).
   */
  function offerWatchInstead(connection: Connection, game: Game): void {
    if (game.visibility === 'public') {
      connection.offer = 'watch';
      send(connection, { type: 'seat_taken' });
      return;
    }
    send(connection, { type: 'error', code: 'GAME_FULL', message: SEAT_TAKEN_MESSAGE });
    connection.socket.close(CLOSE_CODES.GAME_PRIVATE, 'This game is private');
  }

  function refuseTooManySpectators(connection: Connection, player: Player): void {
    logger.warn('spectator refused: too many spectators', {
      ...getConnectionLogFields(connection),
      limit: env.MAX_SPECTATORS_PER_GAME,
      ...getPlayerLogFields(player),
    });
    connection.socket.close(CLOSE_CODES.SPECTATORS_FULL, 'Too many spectators');
  }

  // ── Joining, leaving and presence ──────────────────────────────────────────
  // "Present" = the player has an accepted connection to the game. Everyone in the game is told
  // when a player goes from none to one (connected) or from one to none (disconnected). A
  // takeover changes nothing: the new connection is in before the old one closes.

  /**
   * The connection was accepted: a spectator is added to the game's spectators, a player who
   * wasn't present becomes present. Returns true if everyone (this connection included) was
   * already sent the new game state (because a reconnect deadline changed).
   */
  function enterGame(connection: Connection, game: Game, wasPresent: boolean): boolean {
    const player = connection.player!;
    if (connection.role === 'spectator') {
      // Watching changes no presence and no deadline: only the count (#201).
      if (gameManager.addSpectator(game.gameId, player)) sendSpectatorCount(game);
      return false;
    }
    // The connection itself gets its presence after its first game_state (connectToGame).
    if (!wasPresent) tellPresenceChanged(game, player.playerId, true, connection);
    return syncPresenceAndTell(game.gameId);
  }

  /** The connection closed (it was already taken out of connectionsBySocket). */
  function leaveGame(connection: Connection): void {
    const { gameId, role, player } = connection;
    if (!role || !player) return; // never accepted (refused while connecting)
    if (role === 'visitor') return; // never in the game (#222): nothing to tell
    const game = gameManager.findGame(gameId);
    if (!game) return; // the game left memory (it ended): nothing to tell
    if (role === 'spectator') {
      logger.info('spectator left', getConnectionLogFields(connection));
      // Still watching on a connection that took over? Then the same spectator stays.
      if (hasConnection(gameId, player.playerId, 'spectator')) return;
      if (gameManager.removeSpectator(gameId, player.playerId)) sendSpectatorCount(game);
      return;
    }
    if (!hasConnection(gameId, player.playerId, 'player')) {
      tellPresenceChanged(game, player.playerId, false);
    }
    syncPresenceAndTell(gameId);
  }

  /**
   * After a game update: every visitor or spectator connection whose user now has a seat in the
   * game (they sent 'join', #222) becomes a player's, on the same connection (GitHub issue #201).
   * Everyone hears they are here, and they hear whether the opponent is; the 'game_state' sent
   * next carries their colour. (joinAsPlayer already took a spectator off the game's spectators.)
   */
  function promoteSeated(game: Game): void {
    const promoted: Connection[] = [];
    let spectatorLeft = false;
    for (const connection of connectionsIn(game.gameId)) {
      const playerId = connection.player?.playerId;
      if (connection.role === 'player' || !playerId) continue;
      if (!getColorOf(game, playerId)) continue;
      if (connection.role === 'spectator') spectatorLeft = true;
      logger.info(`${connection.role} took the seat`, getConnectionLogFields(connection));
      connection.role = 'player';
      connection.offer = undefined;
      promoted.push(connection);
    }
    if (promoted.length === 0) return;
    for (const connection of promoted) {
      const playerId = connection.player!.playerId;
      tellPresenceChanged(game, playerId, true);
      send(connection, {
        type: 'opponent_presence',
        connected: isOpponentPresent(game, playerId),
      });
    }
    if (spectatorLeft) sendSpectatorCount(game);
  }

  /**
   * Which players of this game have the game open. The bot never connects, and is always there
   * (#60): updatePresence counts it as present for the reconnect rule, and so does 'presence'.
   */
  function getPresentPlayers(game: Game): Record<Color, boolean> {
    const isPresent = (color: Color) => {
      const seat = game[color];
      if (!seat) return false;
      if (game.bot?.color === color) return true;
      return hasConnection(game.gameId, seat.playerId, 'player');
    };
    return { white: isPresent('white'), black: isPresent('black') };
  }

  /** Update the game's reconnect deadlines (no message sent; see syncPresenceAndTell). */
  function syncPresenceOf(game: Game): boolean {
    return gameManager.updatePresence(game, getPresentPlayers(game));
  }

  /**
   * After someone connected or left: update the game's reconnect deadlines and, if they
   * changed, send everyone the new state ("Black disconnected, 0:59 to come back" or cleared).
   */
  function syncPresenceAndTell(gameId: string): boolean {
    const game = gameManager.findGame(gameId);
    // No game: it left memory (e.g. it just ended).
    if (!game || !syncPresenceOf(game)) return false;
    emitGameUpdated(game);
    return true;
  }

  /**
   * A player connected or left: 'presence' to everyone in the game, spectators too (#220), and
   * 'opponent_presence' to the other player.
   */
  function tellPresenceChanged(
    game: Game,
    playerId: string,
    connected: boolean,
    except?: Connection,
  ): void {
    const presence = getPresentPlayers(game);
    for (const other of audienceOf(game.gameId)) {
      if (other === except) continue;
      send(other, { type: 'presence', ...presence });
      if (other.role === 'player' && other.player?.playerId !== playerId) {
        send(other, { type: 'opponent_presence', connected });
      }
    }
  }

  /** Whether the other player has the game open (spectators don't count, #201). */
  function isOpponentPresent(game: Game, playerId: string): boolean {
    const color = getColorOf(game, playerId);
    if (!color) return false;
    return getPresentPlayers(game)[color === 'white' ? 'black' : 'white'];
  }

  /** How many watch the game, to everyone in it, each time it changes (#201, #220). */
  function sendSpectatorCount(game: Game): void {
    const count = game.spectators.size;
    for (const connection of audienceOf(game.gameId)) {
      send(connection, { type: 'spectators', count });
    }
  }

  // ── Outgoing messages ──────────────────────────────────────────────────────
  function sendGameState(connection: Connection, game: Game): void {
    if (connection.role === 'spectator') {
      send(connection, {
        type: 'game_state',
        game: getGameView(game),
        role: 'spectator',
        yourColor: null,
      });
      return;
    }
    const yourColor = connection.player && getColorOf(game, connection.player.playerId);
    if (yourColor) {
      send(connection, {
        type: 'game_state',
        game: getGameView(game),
        role: 'player',
        yourColor,
      });
    }
  }

  return {
    close() {
      clearInterval(heartbeat);
      stopListening();
      stopListeningToRemovals();
      stopListeningToSaves();
      stopListeningToSeats();
      for (const socket of wss.clients) {
        socket.close(CLOSE_CODES.SERVER_SHUTDOWN, 'Server shutting down');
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
