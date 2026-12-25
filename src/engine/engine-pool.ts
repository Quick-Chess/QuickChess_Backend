/**
 * The engine pool (GitHub issue #59): up to BOT_ENGINE_POOL_SIZE Stockfish processes, started
 * when first needed and then reused, and a queue in front of them.
 *
 *   - Queue: bot moves always go before hints (#142); first come, first served within each.
 *     A request still waiting after BOT_QUEUE_TIMEOUT_MS fails with EngineBusyError.
 *   - A dead process (crash, hang past its deadline, garbage output) is dropped; the next request
 *     starts a fresh one.
 *   - Crash-loop protection: more than MAX_RESTARTS_PER_MINUTE replacements within a minute
 *     makes the pool unavailable (every request fails at once with EngineUnavailableError) until
 *     a minute passes with fewer, so a broken binary can't make the server spawn processes forever.
 */
import { logger as rootLogger } from '../lib/logger/index.js';
import { UciEngine, type SpawnEngine } from './uci-engine.js';
import {
  EngineAbortedError,
  EngineBusyError,
  EngineRequestError,
  EngineUnavailableError,
  type Engine,
  type EngineInfo,
  type EngineStatus,
  type Evaluation,
  type SearchPriority,
  type SearchRequest,
  type SearchResult,
} from './types.js';

export const MAX_RESTARTS_PER_MINUTE = 3;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const logger = rootLogger.child({ service: 'engine' });

export interface EnginePoolOptions {
  size: number;
  queueTimeoutMs: number;
  /** Every search's think time is capped at this. */
  maxMovetimeMs: number;
  hashMb: number;
  /**
   * How long a new process's UCI handshake may take; default HANDSHAKE_TIMEOUT_MS (5 s). Real
   * Stockfish starts in ~50 ms; the real-process tests run a Node script and allow more (#155).
   */
  handshakeTimeoutMs?: number;
  /** See UciEngineOptions.lowPriority (default true; off only in the real-process tests). */
  lowPriority?: boolean;
  /** How to start one process; undefined = not configured (the pool is unavailable). */
  spawn: SpawnEngine | undefined;
  /** Shown in the status when `spawn` is undefined. */
  unavailableReason?: string;
}

interface Waiter {
  request: SearchRequest;
  movetimeMs: number;
  enqueuedAt: number;
  resolve: (result: SearchResult) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  onAbort?: () => void;
}

export class EnginePool implements Engine {
  private readonly engines: UciEngine[] = [];
  private readonly starting = new Set<Promise<void>>();
  private readonly queues: Record<SearchPriority, Waiter[]> = { move: [], hint: [] };
  private restarts: number[] = [];
  private stopped = false;
  private info: EngineInfo | undefined;

  constructor(private readonly options: EnginePoolOptions) {}

  bestMove(request: SearchRequest): Promise<SearchResult> {
    return new Promise<SearchResult>((resolve, reject) => {
      const unavailable = this.unavailableReason();
      if (unavailable) return reject(new EngineUnavailableError(unavailable));
      if (request.signal?.aborted) return reject(new EngineAbortedError());
      if (!Number.isInteger(request.movetimeMs) || request.movetimeMs < 1) {
        return reject(new EngineRequestError('movetimeMs must be a positive integer'));
      }

      const priority = request.priority ?? 'move';
      const waiter: Waiter = {
        request,
        movetimeMs: Math.min(request.movetimeMs, this.options.maxMovetimeMs),
        enqueuedAt: Date.now(),
        resolve,
        reject,
        timer: setTimeout(() => {
          this.removeWaiter(waiter, priority);
          logger.warn('engine request timed out in the queue', {
            priority,
            waitedMs: Date.now() - waiter.enqueuedAt,
            queued: this.queuedCount(),
          });
          reject(new EngineBusyError());
        }, this.options.queueTimeoutMs),
      };
      if (request.signal) {
        waiter.onAbort = () => {
          this.removeWaiter(waiter, priority);
          reject(new EngineAbortedError());
        };
        request.signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.queues[priority].push(waiter);
      this.dispatch();
    });
  }

  async evaluate(
    fen: string,
    movetimeMs: number,
    options: Pick<SearchRequest, 'moves' | 'priority' | 'signal'> = {},
  ): Promise<Evaluation> {
    const { evalCp, mateIn } = await this.bestMove({ fen, movetimeMs, ...options });
    return { ...(evalCp !== undefined && { evalCp }), ...(mateIn !== undefined && { mateIn }) };
  }

  status(): EngineStatus {
    const restartsLastMinute = this.recentRestarts();
    const restartsLast24h = this.restartsSince(Date.now() - DAY_MS);
    const unavailable = this.unavailableReason();
    return {
      state: unavailable ? 'unavailable' : restartsLastMinute > 0 ? 'degraded' : 'ready',
      ...(unavailable
        ? { reason: unavailable }
        : restartsLastMinute > 0 && {
            reason: `${restartsLastMinute} process restart(s) in the last minute`,
          }),
      kind: 'stockfish',
      size: this.options.size,
      started: this.engines.length,
      busy: this.engines.filter((engine) => !engine.idle).length,
      queued: this.queuedCount(),
      restartsLastMinute,
      restartsLast24h,
      ...(this.info && { info: this.info }),
    };
  }

  async warmUp(): Promise<EngineInfo> {
    const unavailable = this.unavailableReason();
    if (unavailable) throw new EngineUnavailableError(unavailable);
    if (this.info) return this.info;
    if (this.engines.length + this.starting.size === 0) this.startOne();
    await Promise.allSettled([...this.starting]);
    if (!this.info) throw new EngineUnavailableError('The engine did not start');
    return this.info;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.rejectQueued(() => new EngineUnavailableError('The engine is shutting down'));
    await Promise.allSettled([...this.starting]); // a process mid-handshake joins `engines` first
    await Promise.all(this.engines.map((engine) => engine.quit()));
    this.engines.length = 0;
    logger.info('engine pool stopped');
  }

  // ── Internals ──────────────────────────────────────────────────────────────

  /** Give waiting requests to idle processes, starting new ones (up to the size) if needed. */
  private dispatch(): void {
    if (this.stopped) return;
    for (;;) {
      const idle = this.engines.find((engine) => engine.alive && engine.idle);
      const waiter = idle && this.takeNext();
      if (!idle || !waiter) break;
      this.run(idle, waiter);
    }
    const queued = this.queuedCount();
    while (
      queued > this.starting.size &&
      this.engines.length + this.starting.size < this.options.size &&
      !this.unavailableReason()
    ) {
      this.startOne();
    }
  }

  private run(engine: UciEngine, waiter: Waiter): void {
    const waitedMs = Date.now() - waiter.enqueuedAt;
    engine
      .run(waiter.request, waiter.movetimeMs, waitedMs)
      .then(waiter.resolve, waiter.reject)
      .finally(() => this.dispatch());
  }

  private startOne(): void {
    const engine = new UciEngine(this.options.spawn!, {
      hashMb: this.options.hashMb,
      ...(this.options.handshakeTimeoutMs !== undefined && {
        handshakeTimeoutMs: this.options.handshakeTimeoutMs,
      }),
      ...(this.options.lowPriority !== undefined && { lowPriority: this.options.lowPriority }),
      onDead: (reason) => this.onDead(engine, reason),
    });
    const started = engine
      .start()
      .then((info) => {
        if (!this.info) logger.info('engine started', { engine: info.name, elo: info.elo });
        this.info = info;
        if (this.stopped) return engine.quit();
        this.engines.push(engine);
      })
      .catch(() => {
        // onDead already logged and counted it.
      })
      .finally(() => {
        this.starting.delete(started);
        this.dispatch();
      });
    this.starting.add(started);
  }

  private onDead(engine: UciEngine, reason: string): void {
    const index = this.engines.indexOf(engine);
    if (index !== -1) this.engines.splice(index, 1);
    if (this.stopped) return;

    this.restarts.push(Date.now());
    const recent = this.recentRestarts();
    logger.warn('engine process replaced', { reason, restartsLastMinute: recent });
    if (recent > MAX_RESTARTS_PER_MINUTE) {
      logger.error('engine unavailable: too many restarts in a minute', {
        restartsLastMinute: recent,
      });
      this.rejectQueued(() => new EngineUnavailableError('The engine keeps crashing'));
    }
    this.dispatch();
  }

  private unavailableReason(): string | undefined {
    if (this.stopped) return 'stopped';
    if (!this.options.spawn) return this.options.unavailableReason ?? 'not configured';
    if (this.recentRestarts() > MAX_RESTARTS_PER_MINUTE)
      return 'too many restarts in the last minute';
    return undefined;
  }

  private recentRestarts(): number {
    return this.restartsSince(Date.now() - MINUTE_MS);
  }

  /** Restarts after `since`; older than a day are forgotten (the longest window asked for). */
  private restartsSince(since: number): number {
    const dayAgo = Date.now() - DAY_MS;
    this.restarts = this.restarts.filter((time) => time > dayAgo);
    return this.restarts.filter((time) => time > since).length;
  }

  private takeNext(): Waiter | undefined {
    const waiter = this.queues.move.shift() ?? this.queues.hint.shift();
    if (waiter) this.release(waiter);
    return waiter;
  }

  private removeWaiter(waiter: Waiter, priority: SearchPriority): void {
    const queue = this.queues[priority];
    const index = queue.indexOf(waiter);
    if (index !== -1) queue.splice(index, 1);
    this.release(waiter);
  }

  /** A waiter left the queue: its timeout and abort listener are no longer needed. */
  private release(waiter: Waiter): void {
    clearTimeout(waiter.timer);
    if (waiter.onAbort) waiter.request.signal?.removeEventListener('abort', waiter.onAbort);
  }

  private rejectQueued(error: () => Error): void {
    for (const priority of ['move', 'hint'] as const) {
      for (const waiter of this.queues[priority].splice(0)) {
        this.release(waiter);
        waiter.reject(error());
      }
    }
  }

  private queuedCount(): number {
    return this.queues.move.length + this.queues.hint.length;
  }
}
