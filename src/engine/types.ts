/**
 * The chess engine's contract (GitHub issue #59). The rest of the app talks to an `Engine` and
 * never to Stockfish directly, so the engine can be the local process pool (engine-pool.ts),
 * the scripted fake (fake-engine.ts) or, later, a separate engine server, without changing the
 * code that asks for moves.
 */

/** Who is waiting for the answer. Bot moves always go before hints (#142). */
export type SearchPriority = 'move' | 'hint';

/** How strong the engine plays. Leave it out for full strength (hints, evaluations). */
export type EngineStrength =
  /** Stockfish's `Skill Level` 0–20 (the levels below its Elo range, #93). */
  | { skillLevel: number }
  /** Stockfish's calibrated `UCI_Elo`, within the range the engine reports (`info().elo`). */
  | { elo: number };

export interface SearchRequest {
  /** The position, as produced by chess.js (checked before it is sent). */
  fen: string;
  /**
   * Moves played since `fen`, in UCI (e2e4, e7e8q), so the engine knows the history and can see
   * repetitions. Each is checked for legality before anything is sent.
   */
  moves?: readonly string[];
  /** How long to think, in ms (capped at BOT_MAX_MOVETIME_MS). Always set: it is the deadline. */
  movetimeMs: number;
  /** Optional extra limits: stop at this depth or node count even if time is left. */
  depth?: number;
  nodes?: number;
  strength?: EngineStrength;
  /** How many best lines to return (1–5, default 1), for the characters' styles (#141). */
  multiPv?: number;
  /** Default 'move'. */
  priority?: SearchPriority;
  /**
   * The game this search belongs to. A process that last searched another game first sends
   * `ucinewgame` (the engine forgets the old game's hash and history). Compared only, never sent.
   */
  gameId?: string;
  /** Abort = stop thinking and discard the answer (resign, takeback, game over). */
  signal?: AbortSignal;
}

/** One of the engine's best lines. A score is from the side to move's point of view. */
export interface EngineLine {
  /** 1 = the best line. */
  rank: number;
  /** The line's first move, in UCI. */
  uciMove: string;
  /** The whole line, in UCI. */
  pv: string[];
  /** Centipawns (100 = one pawn ahead), when there's no forced mate. */
  evalCp?: number;
  /** Mate in this many moves: positive = the side to move mates, negative = gets mated. */
  mateIn?: number;
  depth: number;
  /** Positions searched so far, when the engine says (logged per bot move, #95). */
  nodes?: number;
}

export interface SearchResult {
  /** The engine's choice, in UCI. Checked to be legal in the requested position. */
  uciMove: string;
  /** The best lines, best first (one unless `multiPv` asked for more). */
  lines: EngineLine[];
  /** The best line's score (same meaning as in `EngineLine`). */
  evalCp?: number;
  mateIn?: number;
  /** Time spent thinking, and waiting in the queue before that. */
  searchMs: number;
  waitedMs: number;
}

export interface Evaluation {
  evalCp?: number;
  mateIn?: number;
}

/** What the engine reported about itself during the handshake (never hard-coded). */
export interface EngineInfo {
  /** e.g. "Stockfish 17". */
  name: string;
  /** The `UCI_Elo` range, when the engine has one. */
  elo?: { min: number; max: number };
}

/**
 * ready       → can take requests (processes start when first needed).
 * degraded    → working, but processes were restarted in the last minute.
 * unavailable → can't take requests: not configured, crashing repeatedly, or stopped.
 */
export type EngineState = 'ready' | 'degraded' | 'unavailable';

export interface EngineStatus {
  state: EngineState;
  /** Why it is unavailable or degraded, for logs and the admin page. */
  reason?: string;
  /** 'stockfish' or 'fake'. */
  kind: string;
  /** Processes allowed, started, and busy right now. */
  size: number;
  started: number;
  busy: number;
  /** Requests waiting for a free process. */
  queued: number;
  /** Processes replaced in the last minute (crash, hang, garbage output). */
  restartsLastMinute: number;
  /** Processes replaced in the last 24 hours (the admin's live numbers, #95). */
  restartsLast24h: number;
  /** Known after the first process finished its handshake. */
  info?: EngineInfo;
}

export interface Engine {
  /**
   * True for a scripted engine (the fake: tests and the end-to-end tests): the bot plays its moves
   * exactly as given, never a deliberate mistake of levels 1–3 instead (#148).
   */
  readonly scripted?: boolean;
  /** The best move (and lines) for a position. Rejects with one of the errors below. */
  bestMove(request: SearchRequest): Promise<SearchResult>;
  /** A short search that returns only the evaluation (draw answers, #61). */
  evaluate(
    fen: string,
    movetimeMs: number,
    options?: Pick<SearchRequest, 'moves' | 'priority' | 'signal'>,
  ): Promise<Evaluation>;
  status(): EngineStatus;
  /**
   * Start a process now if none is running, and resolve with what the engine reported about
   * itself (its name and Elo range: GET /bots and custom strengths need them, #62). Rejects
   * with EngineUnavailableError if the engine can't run.
   */
  warmUp(): Promise<EngineInfo>;
  /** Stop every process (quit, then kill) and refuse new requests. */
  stop(): Promise<void>;
}

/** Base class: every engine failure the callers handle. */
export class EngineError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** Waited longer than BOT_QUEUE_TIMEOUT_MS for a free process ("the computer is busy"). */
export class EngineBusyError extends EngineError {
  constructor(message = 'Every engine process is busy') {
    super(message, 'ENGINE_BUSY');
  }
}

/** Not configured, crashing repeatedly, or stopped. */
export class EngineUnavailableError extends EngineError {
  constructor(message = 'The engine is unavailable') {
    super(message, 'ENGINE_UNAVAILABLE');
  }
}

/** The process crashed, hung past its deadline, or answered something invalid. */
export class EngineFailedError extends EngineError {
  constructor(message: string) {
    super(message, 'ENGINE_FAILED');
  }
}

/** The request was aborted by its caller; its answer, if any, was discarded. */
export class EngineAbortedError extends EngineError {
  constructor() {
    super('The search was aborted', 'ENGINE_ABORTED');
  }
}

/** The request itself was invalid (bad FEN, illegal move, out-of-range option). Nothing was sent. */
export class EngineRequestError extends EngineError {
  constructor(message: string) {
    super(message, 'ENGINE_BAD_REQUEST');
  }
}
