/**
 * A fake Stockfish child process for the engine tests (GitHub issue #59): it answers the UCI
 * handshake by itself, records every command, and lets each test decide how a search ends
 * (answer, garbage, silence, crash). No real process is started.
 */
import { EventEmitter } from 'node:events';
import type { EngineProcess } from '../../src/engine/uci-engine.js';

export const STARTING_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export interface FakeProcessOptions {
  /** What to do on `go`: default answers `info … pv e2e4` then `bestmove e2e4` at once. */
  onGo?: (process: FakeEngineProcess, command: string) => void;
  /** Never answer the handshake (to test its timeout). */
  silentHandshake?: boolean;
  /** Exit by itself on `quit` (default true). */
  exitsOnQuit?: boolean;
  pid?: number;
}

export class FakeEngineProcess extends EventEmitter implements EngineProcess {
  readonly commands: string[] = [];
  readonly stdout = new EventEmitter();
  readonly pid: number | undefined;
  exited = false;
  killedWith: NodeJS.Signals | undefined;

  readonly stdin = {
    write: (chunk: string): boolean => {
      for (const command of chunk.split('\n').filter(Boolean)) this.onCommand(command);
      return true;
    },
  };

  constructor(private readonly options: FakeProcessOptions = {}) {
    super();
    this.pid = options.pid;
  }

  /** Write lines to stdout, as the engine would. */
  send(...lines: string[]): void {
    this.stdout.emit('data', Buffer.from(lines.map((line) => `${line}\n`).join('')));
  }

  /** Exit as if it crashed. */
  crash(code = 1): void {
    if (this.exited) return;
    this.exited = true;
    this.emit('exit', code, null);
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killedWith = signal;
    if (!this.exited) {
      this.exited = true;
      this.emit('exit', null, signal);
    }
    return true;
  }

  /** The commands sent since the last `go` started (inclusive of it). */
  get lastGo(): string | undefined {
    return [...this.commands].reverse().find((command) => command.startsWith('go '));
  }

  private onCommand(command: string): void {
    this.commands.push(command);
    if (this.exited) return;
    if (command === 'uci' && !this.options.silentHandshake) {
      this.send(
        'id name Stockfish 17',
        'id author the Stockfish developers',
        'option name Threads type spin default 1 min 1 max 1024',
        'option name UCI_Elo type spin default 1320 min 1320 max 3190',
        'uciok',
      );
    } else if (command === 'isready') {
      this.send('readyok');
    } else if (command.startsWith('go ')) {
      if (this.options.onGo) this.options.onGo(this, command);
      else
        this.send(
          'info depth 10 seldepth 12 multipv 1 score cp 30 nodes 1000 pv e2e4 e7e5',
          'bestmove e2e4 ponder e7e5',
        );
    } else if (command === 'quit' && this.options.exitsOnQuit !== false) {
      this.exited = true;
      this.emit('exit', 0, null);
    }
  }
}

/** A spawn function that records every fake process it starts. */
export function fakeSpawner(options: FakeProcessOptions | (() => FakeProcessOptions) = {}) {
  const processes: FakeEngineProcess[] = [];
  const spawn = () => {
    const process = new FakeEngineProcess(typeof options === 'function' ? options() : options);
    processes.push(process);
    return process;
  };
  return { spawn, processes };
}
