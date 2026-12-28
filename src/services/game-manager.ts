/**
 * The game manager (GitHub issue #217): the one place that holds live games and every action on
 * them. One instance, `gameManager`, owns the only map of games in server memory (gameId → game);
 * each action (create, join, move, resign, draw offers, takeback, hint, presence, ending) is one
 * method on it. HTTP controllers and the WebSocket layer only call these methods.
 *
 * A server restart forgets every live game (accepted, #4 closed). Games leave memory:
 *   - waiting games: cancelled by the creator, or removed when the creator has been away for
 *     CREATOR_AWAY_TIMEOUT_MS; removeStaleWaitingGames() (server.ts, every few hours) is a
 *     safety net for any left over
 *   - Play searches (GitHub issue #242): matched, or removed once PLAY_SEARCH_TIMEOUT_MS passes
 *     (game-removed with 'search_expired') or as soon as the searcher's page disconnects
 *   - finished games: once saved (GitHub issues #177, #221; saveThenRemove): the result to
 *     everyone, one save to the database (game-records.service.ts), the save status to the
 *     players (game-saved), then out of memory, and its connections close with GAME_ENDED.
 *     While it is saved it stays, finished: actions get GAME_OVER, a new connection the result.
 *     From then on it is read only from the database ("past games").
 *
 * Methods announce changes through game-events.ts (game-updated, game-removed, seat-taken); the
 * WebSocket layer listens and pushes them to the browsers, so this file has no socket code.
 */
import { randomInt } from 'node:crypto';
import { env } from '../config/env.js';
import { ChessPosition, canCheckmate } from '../game/chess-rules.js';
import {
  createClock,
  getOppositeColor,
  getRemainingMs,
  runClockFor,
  stopClock,
  switchClock,
  buildGameView,
  buildPlayerView,
  HINTS_PER_GAME,
} from '../game/clock.js';
import { botPlayer, buildBotView, hasOneRealPlayer, isBotPlayerId } from '../game/bot.js';
import { generateGameId } from '../game/game-id.js';
import type { BotStrength } from '../engine/strength.js';
import {
  DEFAULT_TIME_CONTROL,
  CREATOR_AWAY_TIMEOUT_MS,
  FIRST_MOVE_TIMEOUT_MS,
  DISCONNECT_TIMEOUT_MS,
  STARTING_FEN,
  type Color,
  type Game,
  type GameResult,
  type GameStatus,
  type GameSummary,
  type AbortCause,
  type GameView,
  type GameVisibility,
  type SpectateTile,
  type MoveRequest,
  type Player,
  type PlayerView,
  type TimeControl,
} from '../game/types.js';
import {
  BadRequestError,
  ConflictError,
  ForbiddenError,
  InternalError,
  NotFoundError,
  ServiceUnavailableError,
  TooManyRequestsError,
} from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import {
  emitGameRemoved,
  emitGameSaved,
  emitGameUpdated,
  emitSeatTaken,
  onGameRemoved,
} from './game-events.js';
import {
  createGameEligibility,
  joinGameEligibility,
  watchGameEligibility,
} from './game-eligibility.js';
import { saveFinishedGame } from './game-records.service.js';

const logger = rootLogger.child({ service: 'games' });

/** What the creator asks for. 'random' is decided by the server at creation time. */
export type ColorChoice = Color | 'random';

/**
 * Safety net: a game still waiting this long after creation is removed by the cleanup, even if
 * its creator is still there. Normally the creator-away rule removes abandoned games long before.
 */
/** The Spectate list's length, at most (#243). */
export const SPECTATE_LIST_LIMIT = 100;

/** A game as a Spectate list tile (#243): who plays, how far it is, how many watch. */
function buildSpectateTile(game: Game): SpectateTile {
  return {
    gameId: game.gameId,
    status: game.status === 'waiting' ? 'waiting' : 'active',
    white: game.white && game.bot?.color !== 'white' ? buildPlayerView(game.white) : null,
    black: game.black && game.bot?.color !== 'black' ? buildPlayerView(game.black) : null,
    bot: buildBotView(game.bot),
    timeControl: game.timeControl,
    moves: game.moves.length,
    spectators: game.spectators.size,
    createdAt: game.createdAt,
    startedAt: game.startedAt,
  };
}

export const WAITING_GAME_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

/** At most one takeback per game in this long (bot games, #94). */
export const TAKEBACK_INTERVAL_MS = 1000;

/**
 * What someone who isn't a player sees of a **waiting** game (#201): enough to choose to join it
 * (or to watch it, if it is public). Never the moves, clocks or deadlines.
 */
export interface GamePreview {
  role: 'visitor';
  gameId: string;
  status: 'waiting';
  visibility: GameVisibility;
  /** The player waiting for an opponent, and the colour they play. */
  creator: PlayerView;
  creatorColor: Color;
  timeControl: TimeControl;
  /** A seat is empty: the WebSocket message 'join' takes it (#222). */
  canJoin: true;
  /** Public: the visitor may watch instead (the WebSocket connects them as a spectator). */
  canWatch: boolean;
}

/**
 * Who this signed-in user is to a live game (#201), for reading it (GET /games/:id):
 *   player     one of its players
 *   visitor    anyone else, while a seat is empty (they may join it; watch too, if it is public)
 *   spectator  anyone else, once a public game is being played
 */
export type GameAccess =
  | { role: 'player'; game: Game; color: Color }
  | { role: 'visitor'; game: Game }
  | { role: 'spectator'; game: Game };

/** Which color this player plays in this game, or undefined if they are not a player. */
export function getColorOf(game: Game, playerId: string): Color | undefined {
  if (game.white?.playerId === playerId) return 'white';
  if (game.black?.playerId === playerId) return 'black';
  return undefined;
}

export function getGamePreview(game: Game): GamePreview {
  const creatorColor: Color = game.white ? 'white' : 'black';
  return {
    role: 'visitor',
    gameId: game.gameId,
    status: 'waiting',
    visibility: game.visibility,
    creator: buildPlayerView(game[creatorColor]!),
    creatorColor,
    timeControl: game.timeControl,
    canJoin: true,
    canWatch: game.visibility === 'public',
  };
}

/**
 * The game as it may be sent to a browser, with times as of now. Always send this, never the
 * stored game: the stored clock numbers are only correct together with `runningSince`.
 */
export function getGameView(game: Game): GameView {
  return buildGameView(game, Date.now());
}

/**
 * The game as this player sees it: getGameView() plus `yourColor`, so their page knows which side
 * of the board to show (the create and join responses), and `role: 'player'` (#201).
 */
export function getGameViewForPlayer(
  game: Game,
  playerId: string,
): GameView & { role: 'player'; yourColor?: Color } {
  return { ...getGameView(game), role: 'player', yourColor: getColorOf(game, playerId) };
}

/** A public game as a spectator sees it (#201): everything players see, and no colour. */
export function getGameViewForSpectator(
  game: Game,
): GameView & { role: 'spectator'; yourColor: null } {
  return { ...getGameView(game), role: 'spectator', yourColor: null };
}

/**
 * A game needs one real player (#166): the computer's player id never comes from a session, so a
 * player with it here is a bug. Checked before anything changes. 500 INTERNAL_ERROR.
 */
function requireRealPlayer(player: Player): void {
  if (isBotPlayerId(player.playerId)) {
    throw new InternalError("The computer cannot take a player's seat (one real player, #166)");
  }
}

function privateGameError(): ForbiddenError {
  return new ForbiddenError('This game is private', { code: 'GAME_PRIVATE' });
}

/**
 * Games against the computer have no draw by agreement (GitHub issue #185): the bot would accept
 * only in a level endgame, so offers were nearly always declined. Resign, or an automatic draw
 * (stalemate, repetition, 50 moves, insufficient material), ends them instead.
 */
function refuseInBotGame(game: Game): void {
  if (game.bot) {
    throw new ConflictError('Draw offers are only for games between people', {
      code: 'NO_DRAW_IN_BOT_GAME',
    });
  }
}

function requireOpponentDrawOffer(game: Game, color: Color): void {
  if (game.drawOffer !== getOppositeColor(color)) {
    throw new ConflictError('Your opponent has not offered a draw', { code: 'NO_DRAW_OFFER' });
  }
}

/** How long a player may be away from an active game before they lose it. */
function awayLimitMs(game: Game): number {
  return game.bot ? env.BOT_ABANDON_TIMEOUT_MS : DISCONNECT_TIMEOUT_MS;
}

function abortedResult(cause: AbortCause): GameResult {
  return { winner: null, reason: 'aborted', abortedBecause: cause };
}

/** Who a user is on a game's WebSocket (getSocketAccess). */
export type SocketAccess =
  | { game: Game; role: 'player' }
  | { game: Game; role: 'visitor'; offer: 'join'; canWatch: boolean }
  | { game: Game; role: 'visitor'; offer: 'watch' };

/** Play's pick among several searches: an index in [0, count). A spy in tests. */
export const playRandom = {
  index: (count: number): number => randomInt(count),
};

export class GameManager {
  /** The only map of live games (GitHub issue #217): waiting and active games, by id. */
  private readonly games = new Map<string, Game>();

  // Everything else about a game lives on the game itself (game.timer, game.lastTakebackAt),
  // so it leaves memory with the game.
  //
  // A game's timer (game.timer) is set for whichever deadline comes first:
  //   waiting game:
  //   - the creator's away deadline (not back within 1 min → the game is removed)
  //   active game:
  //   - the first-move deadline, before White's opening move (missed → White loses; a bot game
  //     is aborted)
  //   - a disconnected player's deadline (not back within 1 min, 5 in a bot game → they lose)
  //   - the moment the running clock reaches zero (game lost on time)
  // Finished games have none (they stay only while they are saved, #221).

  // Since the server started, for the admin's live numbers.
  private totalGamesStarted = 0;
  private totalGamesFinished = 0;

  // ── Creating, finding, joining ─────────────────────────────────────────────

  /**
   * Create a game with the creator in their chosen seat. The other seat stays empty.
   * The checks, in order: a real player; createGameEligibility (409 GAME_IN_PROGRESS, #175);
   * 503 TOO_MANY_LIVE_GAMES.
   */
  createGame(
    creator: Player,
    colorChoice: ColorChoice,
    visibility: GameVisibility = 'private',
  ): Game {
    requireRealPlayer(creator);
    createGameEligibility(this.findCurrentGameOf(creator.playerId));
    this.requireLiveGameSlot();
    return this.addWaitingGame(creator, colorChoice, visibility);
  }

  /**
   * Start a game against the computer (GitHub issue #60): the player in their chosen seat, the bot
   * in the other, already active. The bot loop (services/bot-player.service.ts) hears the update
   * and plays the bot's moves; if the bot is White it moves first.
   * The checks, in order: a real player; createGameEligibility (409 GAME_IN_PROGRESS, #175);
   * 503 TOO_MANY_LIVE_GAMES, as for any game; 503 BOT_BUSY when MAX_BOT_GAMES bot games are being
   * played.
   * The strength is checked by the caller (engine/strength.ts, resolveBotStrength), and whether
   * bot games are on (services/bots.service.ts, #62).
   */
  createBotGame(
    player: Player,
    colorChoice: ColorChoice,
    strength: BotStrength,
    engine: string | null,
    characterId: string | null = null,
    visibility: GameVisibility = 'private',
  ): Game {
    requireRealPlayer(player);
    createGameEligibility(this.findCurrentGameOf(player.playerId));
    this.requireLiveGameSlot();
    this.requireBotGameSlot();
    const game = this.addWaitingGame(player, colorChoice, visibility);
    const botColor: Color = game.white ? 'black' : 'white';
    game[botColor] = botPlayer(strength, characterId);
    game.bot = { color: botColor, strength, characterId, engine };
    this.startGame(game, Date.now());
    logger.info('bot game created', {
      gameId: game.gameId,
      botColor,
      botLevel: strength.level,
      elo: strength.elo,
      characterId,
      visibility,
    });
    emitGameUpdated(game);
    return game;
  }

  /** The bot games in memory (#234: their engine searches are on game.bot). */
  listBotGames(): Game[] {
    return [...this.games.values()].filter((game) => game.bot);
  }

  /** Bot games being played right now (MAX_BOT_GAMES). */
  countActiveBotGames(): number {
    let count = 0;
    for (const game of this.games.values()) if (game.bot && game.status === 'active') count++;
    return count;
  }

  /**
   * The game with this id, or undefined if there is none, including a waiting game whose
   * creator's away time has just run out (its timer may not have fired yet).
   */
  findGame(gameId: string): Game | undefined {
    const game = this.games.get(gameId);
    const now = Date.now();
    if (!game || this.removeIfCreatorAway(game, now) || this.removeIfSearchExpired(game, now)) {
      return undefined;
    }
    return game;
  }

  /** Like findGame, but throws 404 GAME_NOT_FOUND if there is no such game. */
  getGame(gameId: string): Game {
    const game = this.findGame(gameId);
    if (!game) throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });
    return game;
  }

  /**
   * getGame, as this user may see it: a Play search (#242) is only its player's until it is
   * matched. To anyone else it doesn't exist (404 GAME_NOT_FOUND): it can't be joined or
   * watched by link or code. Once matched it is a public game like any other.
   */
  private getGameFor(gameId: string, playerId: string): Game {
    const game = this.getGame(gameId);
    if (game.searchDeadline !== null && !getColorOf(game, playerId)) {
      throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });
    }
    return game;
  }

  /**
   * Play (GitHub issue #242): pair this player with whoever else is looking for a game.
   *   - a search is waiting: this player takes its empty seat and the game starts for both
   *   - none: a new search for this player (colour random, the default time control), public,
   *     waiting for PLAY_SEARCH_TIMEOUT_MS
   * Several searches waiting (rare: the next Play normally matches the only one): one is picked
   * at random (playRandom, the maintainer's choice), never by age. The checks, in order: a real
   * player; createGameEligibility (409 GAME_IN_PROGRESS, #175: also your own search); a new search
   * needs a free slot (503 TOO_MANY_LIVE_GAMES), being matched doesn't.
   */
  play(player: Player): Game {
    requireRealPlayer(player);
    createGameEligibility(this.findCurrentGameOf(player.playerId));
    const now = Date.now();
    const search = this.pickSearch(now);
    if (search) {
      const color: Color = search.white ? 'black' : 'white';
      search[color] = { ...player };
      search.searchDeadline = null;
      this.startGame(search, now);
      logger.info('play matched', {
        gameId: search.gameId,
        waitedMs: now - search.createdAt.getTime(),
      });
      emitSeatTaken({ gameId: search.gameId, playerId: player.playerId });
      emitGameUpdated(search);
      return search;
    }
    this.requireLiveGameSlot();
    const game = this.addWaitingGame(player, 'random', 'public', { matchmaking: true });
    logger.info('play search started', {
      gameId: game.gameId,
      timeoutMs: env.PLAY_SEARCH_TIMEOUT_MS,
    });
    return game;
  }

  /**
   * A Play search still looking (#242), picked at random among them; expired or abandoned ones
   * are removed first, so they are never picked.
   */
  private pickSearch(now: number): Game | undefined {
    const searches: Game[] = [];
    for (const game of [...this.games.values()]) {
      if (game.status !== 'waiting' || game.searchDeadline === null) continue;
      if (this.removeIfCreatorAway(game, now) || this.removeIfSearchExpired(game, now)) continue;
      searches.push(game);
    }
    if (searches.length <= 1) return searches[0];
    return searches[playRandom.index(searches.length)];
  }

  /**
   * Who this signed-in user is to a live game (#201), for reading it (GET /games/:id); see
   * GameAccess. Throws:
   *   404 GAME_NOT_FOUND  no such game in memory (never existed, cancelled, or finished)
   *   409 GAME_IN_PROGRESS  anyone but its players who has a game of their own (one game per
   *                       player, #175), whatever the game is; details: { gameId, status } of
   *                       theirs, so the app leads them back to it
   *   403 GAME_PRIVATE    a private game being played, to anyone but its players. This tells them
   *                       that a game exists with that id: the maintainer's choice (#201), over
   *                       #188's 404.
   */
  getAccess(gameId: string, playerId: string): GameAccess {
    const game = this.getGameFor(gameId, playerId);
    const color = getColorOf(game, playerId);
    if (color) return { role: 'player', game, color };
    watchGameEligibility(this.findCurrentGameOf(playerId));
    if (game.status === 'waiting') return { role: 'visitor', game };
    if (game.visibility === 'public') return { role: 'spectator', game };
    throw privateGameError();
  }

  /**
   * Who this signed-in user is on the game's WebSocket (GitHub issues #201, #222): one of its
   * players, or a visitor, offered
   *   'join'   a waiting game: its empty seat (canWatch: a public one may be watched instead)
   *   'watch'  a public game being played (or finished, while it is saved)
   * Nobody is seated or watching just by connecting: the visitor answers (joinAsPlayer,
   * requireWatchable). Throws 404 GAME_NOT_FOUND (no such game), 409 GAME_IN_PROGRESS (anyone but
   * its players who has a game of their own, #175) or 403 GAME_PRIVATE (a private game already
   * being played, to anyone but its players).
   */
  getSocketAccess(gameId: string, playerId: string): SocketAccess {
    const game = this.getGameFor(gameId, playerId);
    if (getColorOf(game, playerId)) return { game, role: 'player' };
    watchGameEligibility(this.findCurrentGameOf(playerId));
    if (game.status === 'waiting') {
      return { game, role: 'visitor', offer: 'join', canWatch: game.visibility === 'public' };
    }
    if (game.visibility === 'public') return { game, role: 'visitor', offer: 'watch' };
    throw privateGameError();
  }

  /**
   * May this user watch the game (GitHub issue #222)? Public only (403 GAME_PRIVATE), and not
   * while they have a game of their own (409 GAME_IN_PROGRESS, #175). The spectator limit is the
   * WebSocket layer's (it counts connections).
   */
  requireWatchable(gameId: string, playerId: string): Game {
    const game = this.getGameFor(gameId, playerId);
    if (game.visibility !== 'public') throw privateGameError();
    watchGameEligibility(this.findCurrentGameOf(playerId));
    return game;
  }

  /**
   * Check that this player is in the game; returns the game and their color in it. The start of
   * reading a game, of every action by a player, and of connecting to a game over the WebSocket.
   *   404 GAME_NOT_FOUND  no such game, or the player is not in it (GitHub issue #188): the same
   *                       answer, so an id never tells someone else that a live game exists
   */
  verifyPlayerInGame(gameId: string, playerId: string): { game: Game; color: Color } {
    const game = this.findGame(gameId);
    const color = game ? getColorOf(game, playerId) : undefined;
    if (!game || !color) throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });
    return { game, color };
  }

  /**
   * Take the empty seat. The game becomes 'active' and White has FIRST_MOVE_TIMEOUT_MS to make
   * the first move.
   *
   * Calling it again as someone who is already a player (the creator opening their own link,
   * a refresh, another tab or device) is harmless: the game is returned unchanged.
   * Throws 404 GAME_NOT_FOUND, then joinGameEligibility's 409 GAME_IN_PROGRESS (#175) and
   * 409 GAME_FULL.
   */
  joinAsPlayer(gameId: string, player: Player): Game {
    const game = this.getGameFor(gameId, player.playerId);
    requireRealPlayer(player);
    const eligibility = joinGameEligibility(
      game,
      player.playerId,
      this.findCurrentGameOf(player.playerId),
    );
    if (eligibility.kind === 'rejoin') return game;

    game[eligibility.color] = { ...player };
    // A spectator who takes the empty seat stops watching (#201): the count drops by them.
    game.spectators.delete(player.playerId);
    this.startGame(game, Date.now());
    logger.info('game joined', { gameId });
    emitSeatTaken({ gameId, playerId: player.playerId });

    // Tells the WebSocket layer, so the creator's browser learns "your opponent is here".
    emitGameUpdated(game);
    return game;
  }

  /**
   * Cancel a game nobody has joined yet: its creator is leaving the page. The game is removed
   * from memory, so its link stops working. Nothing is saved (no game was played).
   *   404 GAME_NOT_FOUND    no such game (e.g. already cancelled), or not yours (only the creator,
   *                         its one player while it waits, may cancel it)
   *   409 GAME_NOT_WAITING  someone has already joined (or it is over): it can't be cancelled
   */
  cancelWaitingGame(gameId: string, playerId: string): void {
    const { game } = this.verifyPlayerInGame(gameId, playerId);
    if (game.status !== 'waiting') {
      throw new ConflictError('Your opponent has already joined this game', {
        code: 'GAME_NOT_WAITING',
      });
    }
    this.removeWaitingGame(game);
  }

  // ── Player actions ─────────────────────────────────────────────────────────

  /**
   * Play a move for this player. On success the game is updated and both players are told.
   *
   * Checks: those of verifyPlayerInActiveGame, then
   *   409 NOT_YOUR_TURN    it is the opponent's move
   *   400 ILLEGAL_MOVE     the chess rules don't allow it
   *
   * Clocks: no clock runs before White's first move. White's first move starts Black's clock;
   * from then on every move stops the mover's clock and starts the opponent's.
   * Opening move: White has FIRST_MOVE_TIMEOUT_MS for it or loses. After it, there is no move
   * time limit beyond the clock: a player who stops moving loses when their clock runs out.
   * A move can end the game (checkmate, stalemate, automatic draws).
   * Any move ends an open draw offer (declined by the opponent's move, withdrawn by the
   * offerer's).
   */
  makeMove(gameId: string, playerId: string, request: MoveRequest): Game {
    const now = Date.now();
    const { game, color } = this.verifyPlayerInActiveGame(gameId, playerId, now);

    if (game.turn !== color) {
      throw new ConflictError("It is your opponent's turn", { code: 'NOT_YOUR_TURN' });
    }

    const result = game.position.tryMove(request);
    if (!result.legal) {
      throw new BadRequestError(result.reason, { code: 'ILLEGAL_MOVE' });
    }

    game.fen = result.fen;
    game.turn = result.turn;

    // A draw offer lasts until the next move, whoever plays it: the opponent moving instead of
    // answering declines it, and the offerer moving withdraws it.
    game.drawOffer = null;

    game.clock = switchClock(game.clock, color, now, game.timeControl.incrementMs);
    // The move, with the mover's clock right after it (saved with the game at the end).
    game.moves.push({
      ...result.move,
      clockMsLeft: color === 'white' ? game.clock.whiteMs : game.clock.blackMs,
    });

    // The opening move ends the first-move deadline. From then on only the clocks (and the
    // disconnect rule) can end the game by time: a player who stops moving loses on time.
    game.firstMoveDeadline = null;

    if (result.ending) {
      this.finishGame(game, result.ending, now);
    } else {
      this.scheduleGameTimer(game);
    }

    emitGameUpdated(game);
    return game;
  }

  /** Resign: the opponent wins. Allowed at any time while the game is active. */
  resign(gameId: string, playerId: string): Game {
    const now = Date.now();
    const { game, color } = this.verifyPlayerInActiveGame(gameId, playerId, now);

    this.finishGame(game, { winner: getOppositeColor(color), reason: 'resignation' }, now);
    emitGameUpdated(game);
    return game;
  }

  /**
   * Offer a draw. The offer stays open until the opponent accepts or declines it, or until the
   * next move by either player (see makeMove).
   * If the opponent has already offered a draw, offering one back accepts theirs.
   *   409 NO_DRAW_IN_BOT_GAME   a game against the computer (#185): no draw by agreement there
   *   409 DRAW_TOO_EARLY        no move has been played yet
   *   409 DRAW_ALREADY_OFFERED  you already have an open offer
   */
  offerDraw(gameId: string, playerId: string): Game {
    const now = Date.now();
    const { game, color } = this.verifyPlayerInActiveGame(gameId, playerId, now);
    refuseInBotGame(game);

    if (game.moves.length === 0) {
      throw new ConflictError('A draw can be offered only after the first move', {
        code: 'DRAW_TOO_EARLY',
      });
    }
    if (game.drawOffer === getOppositeColor(color)) {
      this.finishGame(game, { winner: null, reason: 'draw_agreed' }, now);
    } else if (game.drawOffer === color) {
      throw new ConflictError('You have already offered a draw', { code: 'DRAW_ALREADY_OFFERED' });
    } else {
      game.drawOffer = color;
    }

    emitGameUpdated(game);
    return game;
  }

  /**
   * Accept the opponent's draw offer: the game ends in a draw. 409 NO_DRAW_OFFER if none,
   * NO_DRAW_IN_BOT_GAME in a bot game.
   */
  acceptDraw(gameId: string, playerId: string): Game {
    const now = Date.now();
    const { game, color } = this.verifyPlayerInActiveGame(gameId, playerId, now);
    refuseInBotGame(game);
    requireOpponentDrawOffer(game, color);

    this.finishGame(game, { winner: null, reason: 'draw_agreed' }, now);
    emitGameUpdated(game);
    return game;
  }

  /**
   * Decline the opponent's draw offer: the game goes on. 409 NO_DRAW_OFFER if none,
   * NO_DRAW_IN_BOT_GAME in a bot game.
   */
  declineDraw(gameId: string, playerId: string): Game {
    const now = Date.now();
    const { game, color } = this.verifyPlayerInActiveGame(gameId, playerId, now);
    refuseInBotGame(game);
    requireOpponentDrawOffer(game, color);

    game.drawOffer = null;
    emitGameUpdated(game);
    return game;
  }

  // ── Takebacks (bot games, #94) ─────────────────────────────────────────────

  /**
   * Take back the player's last move in a bot game:
   *   - on the player's turn: the bot's last move and the player's move before it (2 plies)
   *   - while the bot is thinking: the player's last move (1 ply); its search is dropped
   * Clocks aren't restored: time spent stays spent, and the clock of the side to move runs (no
   * clock before White's first move, as at the start, with a new 60 s for it). (Bot games have no
   * draw offers, #185.) `takebacks` goes up, which changes the bot's move token, so a late engine
   * answer is dropped (bot-player.service.ts). The game is then "assisted": saved, not counted.
   *   409 NOT_A_BOT_GAME          a game between two people
   *   409 GAME_OVER / GAME_NOT_ACTIVE  as any action
   *   409 TAKEBACK_NOT_AVAILABLE  none of the player's moves to take back
   *   429 TAKEBACK_TOO_SOON       less than a second after the last takeback
   */
  takeback(gameId: string, playerId: string): Game {
    const now = Date.now();
    const { game: found } = this.verifyPlayerInGame(gameId, playerId);
    if (!found.bot) {
      throw new ConflictError('Takebacks are only for games against the computer', {
        code: 'NOT_A_BOT_GAME',
      });
    }
    const { game, color } = this.verifyPlayerInActiveGame(gameId, playerId, now);

    const plies = game.turn === color ? 2 : 1;
    if (game.moves.length < plies) {
      throw new ConflictError('There is no move of yours to take back', {
        code: 'TAKEBACK_NOT_AVAILABLE',
      });
    }
    const last = game.lastTakebackAt;
    if (last !== null && now - last < TAKEBACK_INTERVAL_MS) {
      throw new TooManyRequestsError('One takeback per second', { code: 'TAKEBACK_TOO_SOON' });
    }
    game.lastTakebackAt = now;

    const { fen, turn } = game.position.undo(plies);
    game.moves.splice(-plies, plies);
    game.fen = fen;
    game.turn = turn;
    game.takebacks += 1;
    if (game.moves.length === 0) {
      // Back to the start: as before White's first move, no clock runs and White has 60 s.
      game.clock = stopClock(game.clock, now);
      game.firstMoveDeadline = now + FIRST_MOVE_TIMEOUT_MS;
    } else {
      game.clock = runClockFor(game.clock, turn, now);
    }
    logger.info('takeback', { gameId, plies, takebacks: game.takebacks });

    this.scheduleGameTimer(game);
    emitGameUpdated(game);
    return game;
  }

  // ── Hints (bot games, GitHub issue #142) ───────────────────────────────────

  /**
   * Whether this player may ask for a hint now (services/bot-hints.service.ts runs the search).
   * Checks: those of verifyPlayerInActiveGame, then
   *   409 NOT_A_BOT_GAME       a game between two people
   *   409 HINT_NOT_AVAILABLE   not the player's move (the bot is thinking)
   *   409 HINT_LIMIT_REACHED   all HINTS_PER_GAME hints used
   * Changes nothing: a hint counts only once it is shown (recordHint).
   */
  verifyHintAllowed(gameId: string, playerId: string): { game: Game; color: Color } {
    const { game: found } = this.verifyPlayerInGame(gameId, playerId);
    if (!found.bot) {
      throw new ConflictError('Hints are only for games against the computer', {
        code: 'NOT_A_BOT_GAME',
      });
    }
    const { game, color } = this.verifyPlayerInActiveGame(gameId, playerId, Date.now());
    if (game.turn !== color) {
      throw new ConflictError('A hint is for your own move: wait for the computer', {
        code: 'HINT_NOT_AVAILABLE',
        details: { retryable: false },
      });
    }
    if (game.hintsUsed >= HINTS_PER_GAME) {
      throw new ConflictError(`You have used all ${HINTS_PER_GAME} hints in this game`, {
        code: 'HINT_LIMIT_REACHED',
      });
    }
    return { game, color };
  }

  /**
   * A hint is being shown at the game's current position: it counts (the game is now Assisted),
   * and both players' views get the new count. The caller has checked that the hint still fits
   * the position (bot-hints.service.ts).
   */
  recordHint(game: Game): void {
    game.hintsUsed += 1;
    game.hintPlies.push(game.moves.length);
    emitGameUpdated(game);
  }

  // ── Presence ───────────────────────────────────────────────────────────────

  /**
   * Record which players have the game open (at least one WebSocket connection to it).
   * Called by the WebSocket layer whenever that may have changed.
   *   - active game: a player who goes away gets DISCONNECT_TIMEOUT_MS to come back, or loses
   *     (in a bot game BOT_ABANDON_TIMEOUT_MS, #61; the bot itself is always present)
   *   - waiting game: a creator who goes away gets CREATOR_AWAY_TIMEOUT_MS, or the game is removed
   * Coming back cancels the countdown.
   * Does not emit (the caller sends the state). Returns true if browsers must be sent the new
   * state (the creator's countdown is not shown to anyone, so it never needs that).
   */
  updatePresence(game: Game, present: Record<Color, boolean>): boolean {
    const now = Date.now();
    if (game.status === 'waiting') {
      this.syncCreatorPresence(game, present, now);
      return false;
    }
    if (this.endGameIfTimeIsUp(game, now)) return true;
    if (game.status !== 'active') return false;

    let changed = false;
    for (const color of ['white', 'black'] as const) {
      const deadline = game.disconnectDeadline[color];
      // The bot never connects, and is always there (#60).
      const isPresent = present[color] || game.bot?.color === color;
      if (isPresent && deadline !== null) {
        game.disconnectDeadline[color] = null;
        changed = true;
      } else if (!isPresent && deadline === null) {
        game.disconnectDeadline[color] = now + awayLimitMs(game);
        changed = true;
      }
    }
    if (changed) this.scheduleGameTimer(game);
    return changed;
  }

  // ── Ending a game ──────────────────────────────────────────────────────────

  /**
   * End a bot game without a result (#61): the computer failed twice in a row on the same move
   * (bot-player.service.ts). The player sees why (result.abortedBecause); the game is saved as
   * 'aborted' and isn't counted. Does nothing if the game is not an active bot game any more.
   */
  abortBotGame(gameId: string, cause: AbortCause): void {
    const game = this.games.get(gameId);
    if (!game?.bot || game.status !== 'active') return;
    const now = Date.now();
    if (this.endGameIfTimeIsUp(game, now)) {
      emitGameUpdated(game); // a deadline passed first: that result stands
      return;
    }
    this.finishGame(game, abortedResult(cause), now);
    emitGameUpdated(game);
  }

  // ── A player's current game ────────────────────────────────────────────────

  /**
   * The player's game waiting for an opponent or being played, or null (one at most, #175): the
   * lobby's "your current game". Finished games are in "past games" (game-records.service.ts),
   * read from the database.
   */
  getCurrentGameSummary(playerId: string): GameSummary | null {
    const game = this.findCurrentGameOf(playerId);
    const yourColor = game && getColorOf(game, playerId);
    if (!game || !yourColor) return null;

    const opponent = game[getOppositeColor(yourColor)];
    return {
      gameId: game.gameId,
      status: game.status,
      yourColor,
      opponent: opponent && buildPlayerView(opponent),
      movesPlayed: game.moves.length,
      bot: buildBotView(game.bot),
      takebacks: game.takebacks,
      matchmaking: game.matchmaking,
      createdAt: game.createdAt,
    };
  }

  // ── Housekeeping ───────────────────────────────────────────────────────────

  /**
   * Remove games that are still waiting for an opponent after WAITING_GAME_TTL_MS.
   * Returns how many were removed. `now` is a parameter so tests can control time.
   */
  removeStaleWaitingGames(now: number = Date.now()): number {
    let removed = 0;
    for (const game of this.games.values()) {
      if (game.status === 'waiting' && now - game.createdAt.getTime() > WAITING_GAME_TTL_MS) {
        this.removeWaitingGame(game);
        removed++;
      }
    }
    return removed;
  }

  // ── Spectators (GitHub issues #201, #220) ────────────────────────────────────
  // Kept on the game (game.spectators). The WebSocket layer decides who may watch
  // (getSocketRole) and calls these as people connect and leave.

  /**
   * This user now watches the game. Returns true if they weren't watching it already (the count
   * changed), false if they were, or if the game has left memory.
   */
  addSpectator(gameId: string, spectator: Player): boolean {
    const game = this.findGame(gameId);
    if (!game || game.spectators.has(spectator.playerId)) return false;
    game.spectators.set(spectator.playerId, { name: spectator.name });
    return true;
  }

  /**
   * This user stopped watching the game. Returns true if they were watching it (the count
   * changed), false otherwise, or if the game has left memory.
   */
  removeSpectator(gameId: string, playerId: string): boolean {
    return this.findGame(gameId)?.spectators.delete(playerId) ?? false;
  }

  /**
   * The Spectate list (GitHub issue #243): live games this user may watch, at most
   * SPECTATE_LIST_LIMIT. Public (Spectators On) only; never a Play search (it is its player's
   * until matched, #242), a finished game still being saved, or the user's own game.
   *   being played   most watched first, then the most recently started
   *   waiting        (`waiting`: true) games by link waiting for their second player, newest first
   * Played games come first, so the limit drops waiting ones before them.
   */
  listSpectatable(playerId: string, { waiting }: { waiting: boolean }): SpectateTile[] {
    const now = Date.now();
    const played: Game[] = [];
    const open: Game[] = [];
    for (const game of [...this.games.values()]) {
      if (game.visibility !== 'public' || getColorOf(game, playerId)) continue;
      if (game.status === 'active') {
        if (this.endGameIfTimeIsUp(game, now)) {
          emitGameUpdated(game);
          continue;
        }
        played.push(game);
      } else if (game.status === 'waiting' && waiting && game.searchDeadline === null) {
        if (this.removeIfCreatorAway(game, now)) continue;
        open.push(game);
      }
    }
    played.sort(
      (a, b) =>
        b.spectators.size - a.spectators.size ||
        (b.startedAt?.getTime() ?? 0) - (a.startedAt?.getTime() ?? 0),
    );
    open.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return [...played, ...open].slice(0, SPECTATE_LIST_LIMIT).map(buildSpectateTile);
  }

  /** People watching live games now, each counted once per game (admin's live numbers). */
  countAllSpectators(): number {
    let total = 0;
    for (const game of this.games.values()) total += game.spectators.size;
    return total;
  }

  /** The live numbers for the admin dashboard. */
  getLiveGameStats() {
    // Memory holds waiting and active games, and finished ones only while they are saved (#221):
    // those aren't counted.
    const byStatus = { waiting: 0, active: 0, finished: 0 };
    let publicGames = 0;
    for (const game of this.games.values()) {
      byStatus[game.status]++;
      if (game.visibility === 'public' && game.status !== 'finished') publicGames++;
    }
    return {
      waiting: byStatus.waiting,
      active: byStatus.active,
      /** Live games that anyone signed in may watch (#201). */
      publicGames,
      /** MAX_LIVE_GAMES: creating a game is refused once waiting + active reach it. */
      maxLiveGames: env.MAX_LIVE_GAMES,
      startedSinceServerStart: this.totalGamesStarted,
      finishedSinceServerStart: this.totalGamesFinished,
    };
  }

  /**
   * Any game in memory with this player (#232): waiting, being played, or finished and still
   * being saved. Account deletion is refused while there is one, so no game in memory belongs to
   * a deleted account. Deadlines are checked first, as for the current game.
   */
  findGameInMemoryOf(playerId: string): { gameId: string; status: GameStatus } | undefined {
    const current = this.findCurrentGameOf(playerId);
    if (current) return { gameId: current.gameId, status: current.status };
    for (const game of this.games.values()) {
      if (getColorOf(game, playerId)) return { gameId: game.gameId, status: game.status };
    }
    return undefined;
  }

  /**
   * Resolves once no finished game is waiting for its save (#232): such a game stays in the map
   * until its one save attempt ends (saveThenRemove). Shutdown waits for it before closing the
   * database. Wakes when a game leaves memory, and every 100 ms in case clear() (tests) removed
   * one without the event. Never rejects.
   */
  async waitForSaves(): Promise<void> {
    while ([...this.games.values()].some((game) => game.status === 'finished' && !game.savedToDb)) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, 100);
        const stop = onGameRemoved(done);
        function done() {
          clearTimeout(timer);
          stop();
          resolve();
        }
      });
    }
  }

  /** Forget every game. For tests only. */
  clear(): void {
    for (const game of this.games.values()) {
      this.cancelGameTimer(game);
      // Its engine work stops with it (#234).
      game.bot?.moveSearch?.controller.abort();
      game.bot?.hintSearch?.controller.abort();
    }
    this.games.clear();
    this.totalGamesStarted = 0;
    this.totalGamesFinished = 0;
  }

  // ── Inside: one game per player (GitHub issue #175; the rules: game-eligibility.ts) ──

  /**
   * The player's game in memory, waiting for an opponent or being played (at most one, #175).
   * Deadlines are checked first, so a game whose time ran out, or a waiting game whose creator has
   * been away too long, doesn't count, nor does a finished game still being saved (#221).
   */
  private findCurrentGameOf(playerId: string): Game | undefined {
    const now = Date.now();
    for (const game of this.games.values()) {
      if (!getColorOf(game, playerId)) continue;
      if (this.removeIfCreatorAway(game, now) || this.removeIfSearchExpired(game, now)) continue;
      if (this.endGameIfTimeIsUp(game, now)) emitGameUpdated(game);
      if (game.status !== 'finished') return game;
    }
    return undefined;
  }

  /** 503 TOO_MANY_LIVE_GAMES when the server already holds MAX_LIVE_GAMES games. */
  private requireLiveGameSlot(): void {
    if (this.games.size >= env.MAX_LIVE_GAMES) {
      logger.warn('game refused: live game limit reached', {
        liveGames: this.games.size,
        limit: env.MAX_LIVE_GAMES,
      });
      throw new ServiceUnavailableError(
        'Too many live games are being played. Wait for some time to start a new game.',
        { code: 'TOO_MANY_LIVE_GAMES' },
      );
    }
  }

  /**
   * 503 BOT_BUSY when MAX_BOT_GAMES bot games are being played. The server's limit on all games
   * (MAX_LIVE_GAMES) is checked before it.
   */
  private requireBotGameSlot(): void {
    const botGames = this.countActiveBotGames();
    if (botGames >= env.MAX_BOT_GAMES) {
      logger.warn('bot game refused: server busy', { botGames, botLimit: env.MAX_BOT_GAMES });
      throw new ServiceUnavailableError(
        'The computer is busy with other games. Try again in a moment.',
        { code: 'BOT_BUSY' },
      );
    }
  }

  /** A game id not used by any current game. */
  private generateUniqueGameId(): string {
    // A collision is astronomically unlikely, but checking costs nothing.
    let gameId = generateGameId();
    while (this.games.has(gameId)) gameId = generateGameId();
    return gameId;
  }

  /** A new waiting game in memory, without the limit check. `matchmaking`: a Play search (#242). */
  private addWaitingGame(
    creator: Player,
    colorChoice: ColorChoice,
    visibility: GameVisibility,
    { matchmaking = false }: { matchmaking?: boolean } = {},
  ): Game {
    const color: Color =
      colorChoice === 'random' ? (randomInt(2) === 0 ? 'white' : 'black') : colorChoice;

    const game: Game = {
      gameId: this.generateUniqueGameId(),
      status: 'waiting',
      white: color === 'white' ? { ...creator } : null,
      black: color === 'black' ? { ...creator } : null,
      spectators: new Map(),
      timeControl: { ...DEFAULT_TIME_CONTROL },
      fen: STARTING_FEN,
      turn: 'white',
      moves: [],
      position: new ChessPosition(),
      clock: createClock(DEFAULT_TIME_CONTROL),
      firstMoveDeadline: null,
      disconnectDeadline: { white: null, black: null },
      // The creator's page connects right after creating; until then they count as away.
      creatorAwayDeadline: Date.now() + CREATOR_AWAY_TIMEOUT_MS,
      drawOffer: null,
      result: null,
      bot: null,
      visibility,
      matchmaking,
      searchDeadline: matchmaking ? Date.now() + env.PLAY_SEARCH_TIMEOUT_MS : null,
      takebacks: 0,
      hintsUsed: 0,
      hintPlies: [],
      createdAt: new Date(),
      startedAt: null,
      endedAt: null,
      timer: null,
      lastTakebackAt: null,
      savedToDb: false,
    };

    this.games.set(game.gameId, game);
    this.scheduleGameTimer(game);
    logger.info('game created', { gameId: game.gameId, creatorColor: color, visibility });
    emitSeatTaken({ gameId: game.gameId, playerId: creator.playerId });
    return game;
  }

  /**
   * The last safety net when a game starts (join, bot game): see hasOneRealPlayer. Such a
   * game must not exist, so it is removed from memory (it is still waiting) before the error.
   */
  private requireOneRealPlayer(game: Game): void {
    if (hasOneRealPlayer(game)) return;
    logger.error('a game without one real player was refused', { gameId: game.gameId });
    this.removeWaitingGame(game);
    throw new InternalError('A game needs one real player (#166)');
  }

  /**
   * Both seats are taken: the game becomes 'active' and White has FIRST_MOVE_TIMEOUT_MS for the
   * opening move.
   */
  private startGame(game: Game, now: number): void {
    this.requireOneRealPlayer(game);
    game.status = 'active';
    game.startedAt = new Date(now);
    game.firstMoveDeadline = now + FIRST_MOVE_TIMEOUT_MS;
    // From now on the in-game away rule applies (the WebSocket layer sets it from who is there).
    game.creatorAwayDeadline = null;
    this.scheduleGameTimer(game);
    this.totalGamesStarted++;
  }

  /**
   * Take a waiting game out of memory (cancelled, creator away, or the 4-hour cleanup). The
   * creator's connections still open to it are closed (game-removed event).
   */
  private removeWaitingGame(game: Game): void {
    this.cancelGameTimer(game);
    this.games.delete(game.gameId);
    emitGameRemoved(game.gameId);
  }

  /**
   * Remove a waiting game whose creator has been away for CREATOR_AWAY_TIMEOUT_MS (see
   * syncPresence). Returns true if it was removed.
   */
  private removeIfCreatorAway(game: Game, now: number): boolean {
    const deadline = game.creatorAwayDeadline;
    if (game.status !== 'waiting' || deadline === null || now < deadline) return false;
    this.removeWaitingGame(game);
    logger.info('waiting game removed: creator away', { gameId: game.gameId });
    return true;
  }

  /**
   * Remove a Play search (#242) that found nobody within PLAY_SEARCH_TIMEOUT_MS: its page is told
   * "No opponent found" (game-removed with 'search_expired'). Returns true if it was removed.
   */
  private removeIfSearchExpired(game: Game, now: number): boolean {
    const deadline = game.searchDeadline;
    if (game.status !== 'waiting' || deadline === null || now < deadline) return false;
    this.cancelGameTimer(game);
    this.games.delete(game.gameId);
    emitGameRemoved(game.gameId, 'search_expired');
    logger.info('play search expired: no opponent found', { gameId: game.gameId });
    return true;
  }

  /**
   * The checks every in-game action starts with. Returns the game and the player's color.
   *
   *   404 GAME_NOT_FOUND   no such game, or not one of its players (see verifyPlayerInGame)
   *   409 GAME_NOT_ACTIVE  the game has not started (still waiting for an opponent)
   *   409 GAME_OVER        the game has finished (including: time ran out a moment ago)
   */
  private verifyPlayerInActiveGame(
    gameId: string,
    playerId: string,
    now: number,
  ): { game: Game; color: Color } {
    const { game, color } = this.verifyPlayerInGame(gameId, playerId);

    // The game timer normally ends the game the moment a deadline passes, but an action can
    // arrive in the few milliseconds before that timer runs. The deadlines are the authority,
    // not the timer.
    if (this.endGameIfTimeIsUp(game, now)) emitGameUpdated(game);

    if (game.status === 'waiting') {
      throw new ConflictError('The game has not started yet', { code: 'GAME_NOT_ACTIVE' });
    }
    if (game.status === 'finished') {
      throw new ConflictError('The game is over', { code: 'GAME_OVER' });
    }
    return { game, color };
  }

  private syncCreatorPresence(game: Game, present: Record<Color, boolean>, now: number): void {
    const creatorPresent = game.white ? present.white : present.black;
    // A Play search (#242) ends as soon as its page, once connected, goes away: nobody is
    // matched with someone who isn't there. (Before the first connection, the usual minute.)
    if (game.searchDeadline !== null && !creatorPresent && game.creatorAwayDeadline === null) {
      this.removeWaitingGame(game);
      logger.info('play search cancelled: the player left', { gameId: game.gameId });
      return;
    }
    if (creatorPresent && game.creatorAwayDeadline !== null) {
      game.creatorAwayDeadline = null;
      this.scheduleGameTimer(game);
    } else if (!creatorPresent && game.creatorAwayDeadline === null) {
      game.creatorAwayDeadline = now + CREATOR_AWAY_TIMEOUT_MS;
      this.scheduleGameTimer(game);
    }
  }

  /**
   * The end of a game, after its result (GitHub issues #217, #221), in this order:
   *   1. the result: the caller announces the finished state (game-updated) in the same tick as
   *      finishGame, before the save below can resolve; everyone in the game sees it
   *   2. the save: one attempt (#7). Meanwhile the game stays in memory, finished: every action
   *      gets 409 GAME_OVER, and whoever connects or reads it sees the result
   *   3. the save status (game-saved): the players learn whether it is in their past games
   *   4. out of memory: from now on its id gives 404 GAME_NOT_FOUND, a new connection is refused
   *      (GAME_NOT_FOUND)
   *   5. game-removed: its connections are closed with GAME_ENDED
   * Never rejects (the save never does).
   */
  private async saveThenRemove(game: Game): Promise<void> {
    const saved = await saveFinishedGame(game);
    // Gone meanwhile (clear(), in tests): nothing of it is left to tell.
    if (this.games.get(game.gameId) !== game) return;
    game.savedToDb = saved;
    emitGameSaved({ gameId: game.gameId, saved });
    this.games.delete(game.gameId);
    emitGameRemoved(game.gameId);
  }

  private cancelGameTimer(game: Game): void {
    if (game.timer === null) return;
    clearTimeout(game.timer);
    game.timer = null;
  }

  /** (Re)start the game's timer for its next deadline, if it has one. */
  private scheduleGameTimer(game: Game): void {
    this.cancelGameTimer(game);

    const now = Date.now();
    const delays: number[] = [];
    if (game.status === 'waiting') {
      if (game.creatorAwayDeadline !== null) delays.push(game.creatorAwayDeadline - now);
      if (game.searchDeadline !== null) delays.push(game.searchDeadline - now);
    } else if (game.status === 'active') {
      if (game.firstMoveDeadline !== null) delays.push(game.firstMoveDeadline - now);
      for (const deadline of Object.values(game.disconnectDeadline)) {
        if (deadline !== null) delays.push(deadline - now);
      }
      if (game.clock.running) delays.push(getRemainingMs(game.clock, game.clock.running, now));
    }
    if (delays.length === 0) return;
    const delay = Math.min(...delays);

    const timer = setTimeout(
      () => {
        game.timer = null;
        const firedAt = Date.now();
        if (this.removeIfCreatorAway(game, firedAt)) return;
        if (this.removeIfSearchExpired(game, firedAt)) return;
        if (this.endGameIfTimeIsUp(game, firedAt)) {
          emitGameUpdated(game);
        } else {
          this.scheduleGameTimer(game); // timers can fire a millisecond early; try again
        }
      },
      Math.max(0, delay),
    );
    timer.unref(); // a pending deadline must not keep the process alive at shutdown
    game.timer = timer;
  }

  /**
   * If a deadline has passed at `now`, finish the game:
   *   - opening move not played in time → White loses ('no_first_move'); in a bot game nobody
   *     wins: 'aborted' (#61)
   *   - a player disconnected for DISCONNECT_TIMEOUT_MS (bot games: BOT_ABANDON_TIMEOUT_MS) → they
   *     lose ('disconnected')
   *   - running clock at zero → that side loses on time, or it is a draw if the opponent has no
   *     way to checkmate (e.g. only a king left)
   * If several passed (e.g. the server was busy), the one that passed first decides.
   * Returns true if the game was finished by this call.
   */
  private endGameIfTimeIsUp(game: Game, now: number): boolean {
    if (game.status !== 'active') return false;

    const { running } = game.clock;
    const clockZeroAt =
      running && game.clock.runningSince !== null
        ? game.clock.runningSince + (running === 'white' ? game.clock.whiteMs : game.clock.blackMs)
        : null;

    type Deadline = { at: number | null; reason: GameResult['reason']; loser: Color };
    const deadlines: Deadline[] = [
      { at: game.firstMoveDeadline, reason: 'no_first_move', loser: game.turn },
      { at: game.disconnectDeadline.white, reason: 'disconnected', loser: 'white' },
      { at: game.disconnectDeadline.black, reason: 'disconnected', loser: 'black' },
      { at: clockZeroAt, reason: 'timeout', loser: running ?? game.turn },
    ];
    const passed = deadlines
      .filter((d): d is Deadline & { at: number } => d.at !== null && now >= d.at)
      .sort((a, b) => a.at - b.at);

    const first = passed[0];
    if (!first) return false;

    const loser = first.loser;
    const winner = getOppositeColor(loser);
    if (first.reason === 'no_first_move' && game.bot) {
      logger.info('bot game aborted: no opening move', { gameId: game.gameId });
      this.finishGame(game, abortedResult('no_first_move'), now);
    } else if (first.reason === 'timeout' && !canCheckmate(game.fen, winner)) {
      this.finishGame(game, { winner: null, reason: 'timeout' }, now);
    } else {
      this.finishGame(game, { winner, reason: first.reason }, now);
    }
    return true;
  }

  private finishGame(game: Game, result: GameResult, now: number): void {
    game.status = 'finished';
    this.totalGamesFinished++;
    logger.info('game ended', { gameId: game.gameId });
    game.result = result;
    game.clock = stopClock(game.clock, now);
    game.firstMoveDeadline = null;
    game.disconnectDeadline = { white: null, black: null };
    game.drawOffer = null;
    game.endedAt = new Date(now);
    this.cancelGameTimer(game);
    // Saved, then out of memory (the steps: saveThenRemove). The caller announces the result.
    void this.saveThenRemove(game);
  }
}

/** The one game manager of this server (GitHub issue #217). */
export const gameManager = new GameManager();

/** gameManager.waitForSaves: resolves once no finished game is still being saved. */
export function waitForGameSaves(): Promise<void> {
  return gameManager.waitForSaves();
}
