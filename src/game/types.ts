/**
 * The shapes of a chess game. No HTTP, no WebSocket, no storage — just data (and the game's
 * board, ChessPosition).
 */
import type { ChessPosition } from './chess-rules.js';
import type { BotStrength } from '../engine/strength.js';

export type Color = 'white' | 'black';

/**
 * waiting  → created, one seat still empty (the link has been shared, nobody joined yet)
 * active   → both seats taken, the game is being played
 * finished → the game is over; `result` says how
 */
export type GameStatus = 'waiting' | 'active' | 'finished';

/**
 * Who may see a game (GitHub issue #201), chosen by its creator and never changed:
 * public  → anyone signed in with the link may watch it live (a spectator), and choose to join
 *           while a seat is empty; saved public when it ends (#202)
 * private → its players only (the rules of #188); saved private
 */
export type GameVisibility = 'public' | 'private';

/**
 * Why a game ended.
 *
 * Win/loss:  checkmate, resignation, timeout,
 *            no_first_move (White didn't play the opening move within 60 s),
 *            disconnected (a player was away from the game for 1 minute: connection lost,
 *              tab closed, or the page hidden — another tab or app — during the game)
 * Draw:     stalemate, insufficient_material, threefold_repetition, fifty_move_rule,
 *            draw_agreed, timeout (when the side with time left cannot checkmate)
 * No result: aborted (bot games only, GitHub issue #61: the computer failed twice in a row, or
 *            the opening move was not played within 60 s; no winner, not counted)
 */
export type GameEndReason =
  | 'checkmate'
  | 'resignation'
  | 'timeout'
  | 'no_first_move'
  | 'disconnected'
  | 'stalemate'
  | 'insufficient_material'
  | 'threefold_repetition'
  | 'fifty_move_rule'
  | 'draw_agreed'
  | 'aborted';

export interface GameResult {
  /** null = a draw (see `reason`), or no result ('aborted'). */
  winner: Color | null;
  reason: GameEndReason;
  /**
   * Only with 'aborted' (#61), so the page can say why: the computer had a problem, or the
   * opening move was not played in time. Live games only: past games keep the reason alone.
   */
  abortedBecause?: AbortCause;
}

/** Why a bot game was aborted (#61). */
export type AbortCause = 'engine_failure' | 'no_first_move';

/**
 * How long White has for the opening move once both players are in; missing it loses.
 * (Only White's opening move: after it, nobody is forced to move quickly.)
 */
export const FIRST_MOVE_TIMEOUT_MS = 60 * 1000;

/**
 * A player with no open connection to an active game for this long loses. Browsers close
 * their connection while the game page is hidden (another tab, the app minimised), so this
 * also covers leaving the game for another tab or app.
 */
export const DISCONNECT_TIMEOUT_MS = 60 * 1000;

/**
 * A waiting game whose creator has had no open connection to it for this long is removed: they
 * closed the tab, left the page, or the page is hidden. Counted from creation until the
 * creator's page connects, and again from each time it disconnects.
 */
export const CREATOR_AWAY_TIMEOUT_MS = 60 * 1000;

/**
 * The clocks, as the server stores them.
 *
 * Nothing ticks: `whiteMs`/`blackMs` are the time left at the moment `runningSince`, and the
 * running player's real time left is computed when needed (see clock.ts).
 */
export interface Clock {
  whiteMs: number;
  blackMs: number;
  /** Whose clock is running; null = both stopped (before White's first move, after the end). */
  running: Color | null;
  /** When the running clock was started (milliseconds since 1970), null when stopped. */
  runningSince: number | null;
}

/**
 * The clocks as sent to browsers: the time left at the moment the message was created.
 * The browser counts the `running` one down locally until the next update.
 */
export interface ClockView {
  whiteMs: number;
  blackMs: number;
  running: Color | null;
}

/** A player (a logged-in user) as the server knows them. `playerId` stays on the server. */
export interface Player {
  /** The user's account id. */
  playerId: string;
  /** The user's username. */
  name: string;
}

/**
 * A game against the computer (GitHub issue #60): which side the bot plays and how strongly.
 * Kept on the server; browsers get BotView.
 */
export interface BotSettings {
  color: Color;
  strength: BotStrength;
  /** The named opponent (#141, engine/characters.ts); null for games started before characters. */
  characterId: string | null;
  /** The engine's name and version (e.g. "Stockfish 17"), once known; saved with the game. */
  engine: string | null;
  // The engine work for this game (#234): kept on the game, so it goes with the game. Memory only,
  // never sent or saved.
  /** The search for the bot's next move, while one runs (bot-player.service.ts). */
  moveSearch?: EngineSearch;
  /** The move token of the last engine failure: a second failure on it aborts the game (#61). */
  failedMoveToken?: string;
  /** The player's hint being searched, at most one (bot-hints.service.ts, #142). */
  hintSearch?: EngineSearch;
}

/** An engine search under way for a game: for the move token it was asked at. */
export interface EngineSearch {
  token: string;
  controller: AbortController;
}

/** The bot as browsers see it: its side, display name and strength. Never engine output. */
export interface BotView {
  color: Color;
  /** A display label, e.g. "Stockfish · Level 5" (also the bot side's player name). */
  name: string;
  /** 1–8, or null for a custom Elo. */
  level: number | null;
  /** The approximate Elo; null for full strength. */
  elo: number | null;
  /**
   * The named opponent's id (#141): the frontend finds its name and artwork in GET /bots. Null for
   * games before characters; an id the catalogue doesn't know falls back to `name`.
   */
  characterId: string | null;
}

/** A player as browsers see them: no id. */
export interface PlayerView {
  name: string;
}

/** Time per player, in milliseconds. */
export interface TimeControl {
  initialMs: number;
  /** Added to a player's clock after each of their moves (0 = no increment). */
  incrementMs: number;
}

/** A square name, e.g. "e4". */
export type Square = string;

/** Piece a pawn becomes on the last rank: queen, rook, bishop, knight. */
export type PromotionPiece = 'q' | 'r' | 'b' | 'n';

/** What a player asks for: move the piece on `from` to `to`. */
export interface MoveRequest {
  from: Square;
  to: Square;
  /** Required only when a pawn reaches the last rank. */
  promotion?: PromotionPiece;
}

/** A legal move as the chess rules describe it. */
export interface ChessMove {
  color: Color;
  from: Square;
  to: Square;
  promotion?: PromotionPiece;
  /** Standard Algebraic Notation, the usual way to write a move: "e4", "Nf3", "exd5", "O-O", "e8=Q+". */
  san: string;
}

/** A move that was played in a game. */
export interface PlayedMove extends ChessMove {
  /** The mover's clock right after the move (increment included). Saved with the game. */
  clockMsLeft: number;
}

export interface Game {
  /** Short shareable id, e.g. "k7Fq2xPa". */
  gameId: string;
  status: GameStatus;
  /** null = seat still empty. */
  white: Player | null;
  black: Player | null;
  /**
   * Who is watching now (GitHub issues #201, #220): user id → name, each user once. Only in a
   * public game; the WebSocket layer adds a spectator when they connect and removes them when
   * they leave. Its size is the count every game view carries. Memory only, never saved.
   */
  spectators: Map<string, { name: string }>;
  timeControl: TimeControl;
  /** The board position in FEN notation (the standard one-line text format for a position). */
  fen: string;
  /** Whose move it is. White moves first. */
  turn: Color;
  /** Every move played so far, in order. */
  moves: PlayedMove[];
  /** The board, for checking moves. Kept only in memory: never sent to browsers or saved. */
  position: ChessPosition;
  clock: Clock;
  /**
   * Before the opening move: by when (milliseconds since 1970) White must play it, or lose.
   * null otherwise.
   */
  firstMoveDeadline: number | null;
  /**
   * Per player: by when (milliseconds since 1970) a disconnected player must be back, or lose;
   * null while connected. Kept up to date by the WebSocket layer (syncPresence).
   */
  disconnectDeadline: { white: number | null; black: number | null };
  /**
   * Waiting games only: by when (milliseconds since 1970) the creator must have the game open,
   * or it is removed; null while they have it open, and in every other status.
   */
  creatorAwayDeadline: number | null;
  /** Who has offered a draw that the opponent has not answered yet; null = no offer. */
  drawOffer: Color | null;
  /** null until the game is finished. */
  result: GameResult | null;
  /** A game against the computer; null for a game between two people. */
  bot: BotSettings | null;
  /** Public or private (#201): chosen at creation, never changed. */
  visibility: GameVisibility;
  /**
   * Started with Play (GitHub issue #242): the player was paired with whoever else was looking.
   * Always public. Kept for the game's life.
   */
  matchmaking: boolean;
  /**
   * A Play game still looking for an opponent: by when (milliseconds since 1970) one must be
   * found, or it is removed (PLAY_SEARCH_TIMEOUT_MS). null once matched, and for other games.
   */
  searchDeadline: number | null;
  /** Moves taken back so far (bot games, #94); part of the bot's move token. */
  takebacks: number;
  /** Hints shown so far (bot games, #142; at most HINTS_PER_GAME). */
  hintsUsed: number;
  /** The ply (moves played before it) at which each hint was shown, in order (#142). */
  hintPlies: number[];
  createdAt: Date;
  /** When the second player joined; null while waiting. */
  startedAt: Date | null;
  /** When the game finished; null until then. */
  endedAt: Date | null;
  /**
   * The game's one timer, set by the game manager for whichever deadline comes first (see
   * scheduleGameTimer in game-manager.ts); null when it has none. Kept only in memory, like
   * `position`: never sent to browsers or saved.
   */
  timer: NodeJS.Timeout | null;
  /** When the last takeback was (milliseconds since 1970); null = none yet. Memory only. */
  lastTakebackAt: number | null;
  /**
   * Whether the finished game is in the database (#232). A finished game stays in the games map
   * until its one save attempt ends (#221): finished and not saved yet = its save is running.
   * Memory only.
   */
  savedToDb: boolean;
}

/**
 * A game as sent to browsers (HTTP and WebSocket): players without ids, and times as of now
 * (like the clocks, `firstMoveMsLeft` is counted down by the browser until the next update).
 */
export interface GameView {
  gameId: string;
  status: GameStatus;
  white: PlayerView | null;
  black: PlayerView | null;
  timeControl: TimeControl;
  fen: string;
  turn: Color;
  moves: PlayedMove[];
  clock: ClockView;
  /** Time left for White's opening move (or lose); null when not applicable. */
  firstMoveMsLeft: number | null;
  /** Per player: time left to reconnect (or lose); null while connected. */
  disconnectMsLeft: { white: number | null; black: number | null };
  drawOffer: Color | null;
  result: GameResult | null;
  bot: BotView | null;
  /** Public or private (#201). */
  visibility: GameVisibility;
  /** People watching it now (#201): signed-in users, each counted once; 0 for a private game. */
  spectators: number;
  /** Started with Play (#242). */
  matchmaking: boolean;
  /** A Play game still looking for an opponent (#242): time left to find one; else null. */
  searchMsLeft: number | null;
  takebacks: number;
  /** Hints shown so far (#142); 0 in a game between people. */
  hintsUsed: number;
  /** Hints the player may still ask for (#142); null in a game between people. */
  hintsLeft: number | null;
  /** Takebacks or hints were used (#94, #142): this game won't count in the stats. */
  assisted: boolean;
  createdAt: Date;
  startedAt: Date | null;
  endedAt: Date | null;
}

/**
 * One line in "your current games" (the lobby): a game in server memory that is waiting for an
 * opponent or being played. Finished games are in "past games" (PastGameSummary).
 */
export interface GameSummary {
  gameId: string;
  status: GameStatus;
  yourColor: Color;
  /** null while nobody has joined. */
  opponent: PlayerView | null;
  movesPlayed: number;
  bot: BotView | null;
  takebacks: number;
  /** Started with Play (#242): while waiting, it is still looking for an opponent. */
  matchmaking: boolean;
  createdAt: Date;
}

/**
 * One tile of the Spectate list (GitHub issue #243): a live game anyone signed in may watch. No
 * moves or clocks: opening it (as a spectator) sends the game.
 */
export interface SpectateTile {
  gameId: string;
  /** 'active': being played; 'waiting': a game by link still waiting for its second player. */
  status: 'waiting' | 'active';
  /** null = the seat is empty (waiting), or the computer's seat (see `bot`). */
  white: PlayerView | null;
  black: PlayerView | null;
  /** A game against the computer ("vs computer"); null between two people. */
  bot: BotView | null;
  timeControl: TimeControl;
  /** Moves played so far. */
  moves: number;
  /** People watching it now. */
  spectators: number;
  createdAt: Date;
  startedAt: Date | null;
}

/** The game's result from one player's side. 'aborted': a bot game with no result (#61). */
export type Outcome = 'win' | 'loss' | 'draw' | 'aborted';

/** One line in "past games": a finished game saved in the database, from the account's side. */
export interface PastGameSummary {
  gameId: string;
  yourColor: Color;
  opponent: PlayerView;
  result: GameResult;
  outcome: Outcome;
  movesPlayed: number;
  bot: BotView | null;
  takebacks: number;
  /** Takebacks or hints were used (#94, #142): shown with a badge, not counted in the stats. */
  assisted: boolean;
  hintsUsed: number;
  /** Public or private, as created (#201, saved since #202; older games are private) (#210). */
  visibility: GameVisibility;
  endedAt: Date;
}

/** One page of past games, newest first. */
export interface PastGamesPage {
  games: PastGameSummary[];
  /** 1-based. A page past the end has no games. */
  page: number;
  pageSize: number;
  /** Games matching the filter, over all pages. */
  total: number;
  totalPages: number;
}

/** A saved game with everything needed to replay it. */
export interface PastGame {
  gameId: string;
  white: PlayerView;
  black: PlayerView;
  yourColor: Color;
  result: GameResult;
  outcome: Outcome;
  timeControl: TimeControl;
  /** The clocks when the game ended. */
  finalClock: { whiteMs: number; blackMs: number };
  finalFen: string;
  movesPlayed: number;
  /** Every move, in order. */
  moves: PlayedMove[];
  /** Saved games from before GitHub issue #177 may be a rematch of another; null otherwise. */
  rematchOf: string | null;
  bot: BotView | null;
  takebacks: number;
  /** See PastGameSummary. */
  assisted: boolean;
  hintsUsed: number;
  /** The plies at which hints were shown (#142): the replay can mark them. */
  hintPlies: number[];
  /** See PastGameSummary (#210). */
  visibility: GameVisibility;
  createdAt: Date;
  startedAt: Date;
  endedAt: Date;
}

/**
 * A player in a public replay or a profile's list (#202): the name they played under, and the
 * username whose profile it links to; null for the computer, or an account that is banned or
 * no longer exists (no profile to show).
 */
export interface PublicPlayerView {
  name: string;
  profile: string | null;
}

/**
 * A saved game for anyone signed in (GET /public-games/:id, #202): a public game, or a game you
 * played (then `youPlayed`, so the app can open your own Past games page, which has analysis).
 * No analysis and nothing private: no user ids, no session data.
 */
export interface PublicGame {
  gameId: string;
  visibility: GameVisibility;
  white: PublicPlayerView;
  black: PublicPlayerView;
  result: GameResult;
  timeControl: TimeControl;
  finalClock: { whiteMs: number; blackMs: number };
  finalFen: string;
  movesPlayed: number;
  moves: PlayedMove[];
  bot: BotView | null;
  /** Takebacks or hints were used (#94, #142). */
  assisted: boolean;
  takebacks: number;
  hintsUsed: number;
  youPlayed: boolean;
  startedAt: Date;
  endedAt: Date;
}

/** A player's profile (GET /players/:username, #202). */
export interface PlayerProfile {
  username: string;
  joinedAt: Date;
  /**
   * Wins, losses and draws, counted as GET /me/stats counts them: against people and against the
   * computer apart (#62), aborted and assisted games left out, private games included (counts
   * only).
   */
  stats: { human: PlayerStats; bot: PlayerStats };
}

/** One of a profile's public games, from that player's side. */
export interface PublicGameSummary {
  gameId: string;
  /** The colour the profile's player played. */
  color: Color;
  opponent: PublicPlayerView;
  bot: BotView | null;
  result: GameResult;
  outcome: Outcome;
  timeControl: TimeControl;
  movesPlayed: number;
  assisted: boolean;
  endedAt: Date;
}

/** A page of a profile's public games, newest first; `nextCursor` null on the last page. */
export interface PublicGamesPage {
  games: PublicGameSummary[];
  nextCursor: string | null;
}

/** An account's results over its saved games. */
export interface PlayerStats {
  played: number;
  wins: number;
  losses: number;
  draws: number;
}

/** The standard starting position. */
export const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

/** The only time control for now: 10 minutes per player, no increment. */
export const DEFAULT_TIME_CONTROL: TimeControl = { initialMs: 10 * 60 * 1000, incrementMs: 0 };
