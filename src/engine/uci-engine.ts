/**
 * One Stockfish process, driven over UCI through its stdin and stdout (GitHub issue #59).
 *
 * The process is a child of this server (no shell, no network, no extra port): the server writes
 * commands to it and reads its answers line by line, all asynchronously, so the event loop never
 * waits on the engine. One search at a time per process; the pool (engine-pool.ts) owns the queue.
 *
 * Deadlines: a search asked to think for T ms gets until T + STOP_GRACE_MS to answer. Then it is
 * sent `stop`; if no `bestmove` comes within KILL_GRACE_MS more, the process is killed and the
 * search fails. A process that exits, writes garbage or breaks a deadline is "dead": the pool
 * replaces it.
 */
import { spawn } from 'node:child_process';
import { setPriority } from 'node:os';
import { isLegalUciMove } from '../game/chess-rules.js';
import {
  LineSplitter,
  buildSearchCommands,
  parseBestMove,
  parseEloOption,
  parseIdName,
  parseInfoLine,
} from './uci.js';
import {
  EngineAbortedError,
  EngineFailedError,
  type EngineInfo,
  type EngineLine,
  type SearchRequest,
  type SearchResult,
} from './types.js';

/** After the requested think time: how long until `stop` is sent, then until the kill. */
export const STOP_GRACE_MS = 500;
export const KILL_GRACE_MS = 500;
/** The handshake (`uci` → `uciok`, then `isready` → `readyok`) must finish within this. */
export const HANDSHAKE_TIMEOUT_MS = 5_000;
/** `quit` → this long to exit by itself before it is killed. */
export const QUIT_GRACE_MS = 500;
/** Lower OS priority (Unix nice 10), so the game server's own work always goes first. */
const LOW_PRIORITY = 10;

/** The parts of a child process this class uses (a fake one in the tests). */
export interface EngineProcess {
  readonly pid?: number | undefined;
  readonly stdin: { write(chunk: string): unknown } | null;
  readonly stdout: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  } | null;
  on(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type SpawnEngine = () => EngineProcess;

export interface UciEngineOptions {
  hashMb: number;
  /** How long the UCI handshake may take; default HANDSHAKE_TIMEOUT_MS (#155). */
  handshakeTimeoutMs?: number;
  /**
   * Run the process below normal OS priority, so engine thinking never slows human games
   * (default true). The real-process tests turn it off: on a machine busy with the test run, a
   * low-priority child can be starved past its deadlines (#155).
   */
  lowPriority?: boolean;
  /** Called once when the process dies (exit, garbage, deadline), with the reason. */
  onDead?: (reason: string) => void;
}

/**
 * Starts a real Stockfish binary: no shell, stderr ignored, no window on Windows. `args` are
 * fixed by the caller, never user input (the integration tests run a stand-in engine script).
 */
export function spawnStockfish(path: string, args: readonly string[] = []): SpawnEngine {
  return () =>
    spawn(path, [...args], {
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
}

interface RunningSearch {
  request: SearchRequest;
  lines: Map<number, EngineLine>;
  startedAt: number;
  waitedMs: number;
  resolve: (result: SearchResult) => void;
  reject: (error: Error) => void;
  /** Set once `stop` was sent because of an abort: the answer will be discarded. */
  aborted: boolean;
  timers: NodeJS.Timeout[];
  onAbort?: () => void;
}

export class UciEngine {
  private readonly process: EngineProcess;
  private readonly splitter: LineSplitter;
  private info: EngineInfo | undefined;
  private handshake:
    { stage: 'uci' | 'ready'; resolve: () => void; reject: (e: Error) => void } | undefined;
  private search: RunningSearch | undefined;
  /** The game of the last search that named one (ucinewgame when it changes). */
  private lastGameId: string | undefined;
  private deadReason: string | undefined;
  private name = 'unknown engine';
  private elo: EngineInfo['elo'];

  constructor(
    spawnEngine: SpawnEngine,
    private readonly options: UciEngineOptions,
  ) {
    this.splitter = new LineSplitter((line) => this.onLine(line));
    this.process = spawnEngine();
    this.process.on('error', (error) => this.die(`process error: ${error.message}`));
    this.process.on('exit', (code, signal) =>
      this.die(`process exited (code ${code}, signal ${signal})`),
    );
    this.process.stdout?.on('data', (chunk) => {
      if (!this.splitter.push(chunk.toString())) this.die('output line too long');
    });
    if (this.process.pid !== undefined && options.lowPriority !== false) {
      try {
        setPriority(this.process.pid, LOW_PRIORITY);
      } catch {
        // Not allowed on this system: the engine runs at normal priority.
      }
    }
  }

  /** The UCI handshake and our fixed options. Resolves with what the engine reported. */
  async start(): Promise<EngineInfo> {
    await new Promise<void>((resolve, reject) => {
      if (this.deadReason) return reject(new EngineFailedError(this.deadReason));
      const timer = setTimeout(() => {
        this.handshake = undefined;
        this.kill('handshake timed out');
        reject(new EngineFailedError('handshake timed out'));
      }, this.options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
      this.handshake = {
        stage: 'uci',
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      this.write('uci');
    });
    this.info = { name: this.name, ...(this.elo && { elo: this.elo }) };
    return this.info;
  }

  get alive(): boolean {
    return this.deadReason === undefined;
  }

  get idle(): boolean {
    return this.search === undefined;
  }

  get engineInfo(): EngineInfo | undefined {
    return this.info;
  }

  /**
   * One search. `movetimeMs` is already capped by the pool; `waitedMs` is the time it spent in
   * the queue. Rejects with EngineRequestError (nothing sent), EngineAbortedError or
   * EngineFailedError.
   */
  run(request: SearchRequest, movetimeMs: number, waitedMs: number): Promise<SearchResult> {
    return new Promise<SearchResult>((resolve, reject) => {
      if (this.deadReason) return reject(new EngineFailedError(this.deadReason));
      if (this.search) return reject(new EngineFailedError('engine is busy'));
      const commands = buildSearchCommands(request, movetimeMs, this.info); // throws before anything is sent

      const search: RunningSearch = {
        request,
        lines: new Map(),
        startedAt: Date.now(),
        waitedMs,
        resolve,
        reject,
        aborted: false,
        timers: [],
      };
      this.search = search;

      // The deadline: stop, then kill.
      search.timers.push(
        setTimeout(() => {
          this.write('stop');
          search.timers.push(
            setTimeout(() => this.kill(`no answer ${KILL_GRACE_MS} ms after stop`), KILL_GRACE_MS),
          );
        }, movetimeMs + STOP_GRACE_MS),
      );

      if (request.signal) {
        if (request.signal.aborted) {
          this.finish(search);
          return reject(new EngineAbortedError());
        }
        search.onAbort = () => {
          search.aborted = true;
          this.write('stop'); // the bestmove that follows is discarded; the process stays usable
        };
        request.signal.addEventListener('abort', search.onAbort, { once: true });
      }

      // A process serves many games in turn: tell it when a different game starts.
      if (request.gameId !== undefined && request.gameId !== this.lastGameId) {
        this.lastGameId = request.gameId;
        this.write('ucinewgame');
      }
      for (const command of commands) this.write(command);
    });
  }

  /** `quit`, then a kill if it hasn't exited by itself. Resolves once it is gone. */
  async quit(): Promise<void> {
    if (this.deadReason) return;
    const exited = new Promise<void>((resolve) => this.process.on('exit', () => resolve()));
    this.write('quit');
    const timer = setTimeout(() => this.kill('did not quit in time'), QUIT_GRACE_MS);
    await exited;
    clearTimeout(timer);
  }

  /** Kill the process now (a deadline was broken, or it misbehaved). */
  kill(reason: string): void {
    if (this.deadReason) return;
    this.die(reason); // first: the exit event that the kill causes must not replace the reason
    this.process.kill('SIGKILL');
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  private write(command: string): void {
    if (this.deadReason) return;
    try {
      this.process.stdin?.write(`${command}\n`);
    } catch (error) {
      this.die(`could not write to the engine: ${(error as Error).message}`);
    }
  }

  private onLine(line: string): void {
    if (this.handshake) return this.onHandshakeLine(line);
    const search = this.search;
    if (!search) return; // e.g. a late info line after an answer: ignored

    const info = parseInfoLine(line);
    if (info) {
      search.lines.set(info.rank, info);
      return;
    }
    const best = parseBestMove(line);
    if (best) this.onBestMove(search, best.move);
  }

  private onHandshakeLine(line: string): void {
    const handshake = this.handshake!;
    if (handshake.stage === 'uci') {
      this.name = parseIdName(line) ?? this.name;
      this.elo = parseEloOption(line) ?? this.elo;
      if (line === 'uciok') {
        handshake.stage = 'ready';
        this.write('setoption name Threads value 1');
        this.write(`setoption name Hash value ${this.options.hashMb}`);
        this.write('isready');
      }
    } else if (line === 'readyok') {
      this.handshake = undefined;
      handshake.resolve();
    }
  }

  private onBestMove(search: RunningSearch, move: string | null): void {
    this.finish(search);
    if (search.aborted) return search.reject(new EngineAbortedError());

    const { fen, moves = [] } = search.request;
    if (move === null) return search.reject(new EngineFailedError('the engine found no move'));
    // Never trust the engine blindly: an illegal answer is a failure, never applied.
    if (!isLegalUciMove(fen, moves, move)) {
      return search.reject(new EngineFailedError(`the engine answered an illegal move: ${move}`));
    }

    const lines = [...search.lines.values()]
      .filter((line) => line.rank <= (search.request.multiPv ?? 1))
      .sort((a, b) => a.rank - b.rank);
    const best = lines[0];
    search.resolve({
      uciMove: move,
      lines,
      ...(best?.evalCp !== undefined && { evalCp: best.evalCp }),
      ...(best?.mateIn !== undefined && { mateIn: best.mateIn }),
      searchMs: Date.now() - search.startedAt,
      waitedMs: search.waitedMs,
    });
  }

  /** The search is over: clear its timers and abort listener. */
  private finish(search: RunningSearch): void {
    for (const timer of search.timers) clearTimeout(timer);
    if (search.onAbort) search.request.signal?.removeEventListener('abort', search.onAbort);
    if (this.search === search) this.search = undefined;
  }

  private die(reason: string): void {
    if (this.deadReason) return;
    this.deadReason = reason;
    this.handshake?.reject(new EngineFailedError(reason));
    this.handshake = undefined;
    const search = this.search;
    if (search) {
      this.finish(search);
      search.reject(search.aborted ? new EngineAbortedError() : new EngineFailedError(reason));
    }
    this.options.onDead?.(reason);
  }
}
