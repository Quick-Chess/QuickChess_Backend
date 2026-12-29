/**
 * A scripted engine for tests, local development and the end-to-end suite (GitHub issue #59):
 * no Stockfish needed. `BOT_ENGINE=fake` uses it, only together with the shared test database
 * (config/env.ts), so production never runs it.
 *
 * Without a script it plays the first legal move in alphabetical UCI order: deterministic, always
 * legal, and good enough to drive a game. Tests can script moves and evaluations, add a delay,
 * or make the next search crash or hang (to test the callers' failure handling).
 */
import { isLegalUciMove, legalUciMoves } from '../game/chess-rules.js';
import {
  EngineAbortedError,
  EngineFailedError,
  EngineRequestError,
  EngineUnavailableError,
  type Engine,
  type EngineInfo,
  type EngineLine,
  type EngineStatus,
  type Evaluation,
  type SearchRequest,
  type SearchResult,
} from './types.js';

export interface FakeEngineScript {
  /** The move to play for a request (must be legal); default: the first legal move. */
  move?: (request: SearchRequest) => string;
  /** The score to report, from the side to move's point of view; default 0. */
  evalCp?: (request: SearchRequest) => number;
  /**
   * The best lines to report (the characters' styles, #141), best first; default one line: the
   * move with `evalCp`. Each line's move must be legal. Cut to the request's `multiPv`.
   */
  lines?: (request: SearchRequest) => Omit<EngineLine, 'rank' | 'pv' | 'depth'>[];
  /** How long each search "thinks", in ms; default 0 (answers on the next tick). */
  delayMs?: number;
  /**
   * Whether the bot plays the scripted moves as given (Engine.scripted); default true. False lets
   * the levels' deliberate mistakes happen, as with the real engine (their tests, #148).
   */
  scripted?: boolean;
}

/**
 * A script that plays `line` as the bot's moves, in order, while each is legal, then the first
 * legal move (BOT_FAKE_LINE, #60). The bot's n-th move is line[n], whichever side it plays.
 */
export function fakeLineScript(line: readonly string[]): FakeEngineScript {
  return {
    move: (request) => {
      const moves = request.moves ?? [];
      const planned = line[Math.floor(moves.length / 2)];
      if (planned && isLegalUciMove(request.fen, moves, planned)) return planned;
      return legalUciMoves(request.fen, moves)[0]!;
    },
  };
}

/** What the fake reports about itself: Stockfish 17's Elo range, so custom strengths work. */
const FAKE_ENGINE_INFO: EngineInfo = Object.freeze({
  name: 'Fake engine',
  elo: Object.freeze({ min: 1320, max: 3190 }),
});

export class FakeEngine implements Engine {
  /** Every request received, in order (for assertions). */
  readonly requests: SearchRequest[] = [];
  private nextFailure: 'crash' | 'hang' | undefined;
  private stopped = false;
  private busy = 0;

  readonly scripted: boolean;

  constructor(private readonly script: FakeEngineScript = {}) {
    this.scripted = script.scripted ?? true;
  }

  /** The next search fails like a crashed process, or never answers (until aborted). */
  failNext(kind: 'crash' | 'hang'): void {
    this.nextFailure = kind;
  }

  bestMove(request: SearchRequest): Promise<SearchResult> {
    if (this.stopped)
      return Promise.reject(new EngineUnavailableError('The engine is shutting down'));
    if (request.signal?.aborted) return Promise.reject(new EngineAbortedError());
    this.requests.push(request);
    const moves = request.moves ?? [];
    const legal = legalUciMoves(request.fen, moves);
    if (legal.length === 0)
      return Promise.reject(new EngineRequestError('No legal move in this position'));

    const failure = this.nextFailure;
    this.nextFailure = undefined;
    this.busy += 1;

    return new Promise<SearchResult>((resolve, reject) => {
      // Set below; onAbort may run before (a hang) or after it is set.
      const pending: { timer?: NodeJS.Timeout } = {};
      const done = () => {
        this.busy -= 1;
        request.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        clearTimeout(pending.timer);
        done();
        reject(new EngineAbortedError());
      };
      request.signal?.addEventListener('abort', onAbort, { once: true });
      if (failure === 'hang') return; // only an abort ends it

      pending.timer = setTimeout(() => {
        done();
        if (failure === 'crash') return reject(new EngineFailedError('fake engine crashed'));
        const move = this.script.move?.(request) ?? legal[0]!;
        if (!isLegalUciMove(request.fen, moves, move)) {
          return reject(new EngineFailedError(`the engine answered an illegal move: ${move}`));
        }
        const evalCp = this.script.evalCp?.(request) ?? 0;
        const scripted = this.script.lines?.(request)?.slice(0, request.multiPv ?? 1);
        if (scripted?.some((line) => !isLegalUciMove(request.fen, moves, line.uciMove))) {
          return reject(new EngineFailedError('the engine answered an illegal line'));
        }
        const lines: EngineLine[] = scripted?.length
          ? scripted.map((line, index) => ({
              ...line,
              rank: index + 1,
              pv: [line.uciMove],
              depth: 1,
            }))
          : [{ rank: 1, uciMove: move, pv: [move], evalCp, depth: 1 }];
        resolve({
          uciMove: move,
          lines,
          evalCp,
          searchMs: this.script.delayMs ?? 0,
          waitedMs: 0,
        });
      }, this.script.delayMs ?? 0);
    });
  }

  async evaluate(
    fen: string,
    movetimeMs: number,
    options: Pick<SearchRequest, 'moves' | 'priority' | 'signal'> = {},
  ): Promise<Evaluation> {
    const { evalCp } = await this.bestMove({ fen, movetimeMs, ...options });
    return evalCp === undefined ? {} : { evalCp };
  }

  async warmUp(): Promise<EngineInfo> {
    if (this.stopped) throw new EngineUnavailableError('The engine is shutting down');
    return FAKE_ENGINE_INFO;
  }

  status(): EngineStatus {
    return {
      state: this.stopped ? 'unavailable' : 'ready',
      ...(this.stopped && { reason: 'stopped' }),
      kind: 'fake',
      size: 1,
      started: 1,
      busy: this.busy,
      queued: 0,
      restartsLastMinute: 0,
      restartsLast24h: 0,
      info: FAKE_ENGINE_INFO,
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }
}
