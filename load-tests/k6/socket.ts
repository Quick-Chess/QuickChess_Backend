/**
 * One game connection (GitHub issue #257): /ws/games/<gameId> with the Origin and the session
 * cookie, as the browser opens it. Messages are JSON (src/websocket/protocol.ts). The scripts
 * wait for what they expect with waitFor; a close rejects every wait still open.
 */
import { WebSocket } from 'k6/websockets';
import { clearTimeout, setTimeout } from 'k6/timers';
import { ORIGIN, TIMEOUTS, WS_URL } from './config.ts';
import { appErrors, wsConnect } from './metrics.ts';

/** Close codes that mean the game is over or gone (protocol.ts CLOSE_CODES). */
export const GAME_OVER_CODES = [4000, 4404];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Message = { type: string } & Record<string, any>;

export class SocketClosed extends Error {
  readonly code: number;
  readonly reason: string;
  constructor(code: number, reason: string) {
    super(`connection closed ${code}${reason ? ` (${reason})` : ''}`);
    this.code = code;
    this.reason = reason;
  }
}

export class WaitTimedOut extends Error {}

interface Waiter {
  matches: (message: Message) => boolean;
  resolve: (message: Message) => void;
  reject: (error: Error) => void;
  timer: number;
}

export class GameSocket {
  /** The last message of each type. */
  readonly latest = new Map<string, Message>();
  /** The close, once it happened. */
  closedWith: SocketClosed | undefined;
  /** Called for every message (spectators count their updates). */
  onMessage: ((message: Message) => void) | undefined;

  private readonly ws: WebSocket;
  private waiters: Waiter[] = [];
  private closeListeners: (() => void)[] = [];

  readonly gameId: string;

  private constructor(gameId: string, cookie: string) {
    this.gameId = gameId;
    this.ws = new WebSocket(`${WS_URL}/ws/games/${gameId}`, null, {
      headers: { Origin: ORIGIN, Cookie: cookie },
    });
    this.ws.onmessage = (event: { data: string }) => this.receive(event.data);
    this.ws.onclose = (event: { code?: number; reason?: string }) =>
      this.closed(event?.code ?? 1006, event?.reason ?? '');
    this.ws.onerror = () => {
      // The close follows; nothing to do here.
    };
  }

  /** Open the game's connection and wait for 'authenticated' (measured as ws_connect). */
  static async open(gameId: string, cookie: string): Promise<GameSocket> {
    const started = Date.now();
    const socket = new GameSocket(gameId, cookie);
    await socket.waitFor(
      (message) => message.type === 'authenticated',
      TIMEOUTS.connect,
      'authenticated',
    );
    wsConnect.add(Date.now() - started);
    return socket;
  }

  /** The game in the last game_state. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get game(): Record<string, any> | undefined {
    return this.latest.get('game_state')?.game;
  }

  /** Forget the last message of a type, so a wait matches only a new one. */
  forget(type: string): void {
    this.latest.delete(type);
  }

  send(message: Message): void {
    this.ws.send(JSON.stringify(message));
  }

  /**
   * The first message that `matches`: one already received (the last of its type) or the next.
   * Rejects with WaitTimedOut after `timeoutMs`, or SocketClosed when the connection closes.
   */
  waitFor(
    matches: (message: Message) => boolean,
    timeoutMs: number,
    what: string,
  ): Promise<Message> {
    for (const message of this.latest.values()) {
      if (matches(message)) return Promise.resolve(message);
    }
    if (this.closedWith) return Promise.reject(this.closedWith);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        matches,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((other) => other !== waiter);
          reject(new WaitTimedOut(`no ${what} within ${timeoutMs} ms (game ${this.gameId})`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  /** The next game_state for which `matches(game)` is true (the current one counts). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  waitForGame(matches: (game: Record<string, any>) => boolean, timeoutMs: number, what: string) {
    return this.waitFor(
      (message) => message.type === 'game_state' && matches(message.game),
      timeoutMs,
      what,
    );
  }

  /** Close (if still open) and wait for the close, at most TIMEOUTS.close. */
  close(): Promise<void> {
    if (this.closedWith) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, TIMEOUTS.close);
      this.closeListeners.push(() => {
        clearTimeout(timer);
        resolve();
      });
      this.ws.close();
    });
  }

  /** Wait for the server to close the connection (after a result), at most `timeoutMs`. */
  closedByServer(timeoutMs = TIMEOUTS.close): Promise<SocketClosed | undefined> {
    if (this.closedWith) return Promise.resolve(this.closedWith);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(undefined), timeoutMs);
      this.closeListeners.push(() => {
        clearTimeout(timer);
        resolve(this.closedWith);
      });
    });
  }

  private receive(data: string): void {
    let message: Message;
    try {
      message = JSON.parse(data) as Message;
    } catch {
      appErrors.add(1, { code: 'BAD_JSON' });
      return;
    }
    this.latest.set(message.type, message);
    if (message.type === 'error') appErrors.add(1, { code: String(message.code) });
    this.onMessage?.(message);
    const matched = this.waiters.filter((waiter) => waiter.matches(message));
    if (matched.length === 0) return;
    this.waiters = this.waiters.filter((waiter) => !matched.includes(waiter));
    for (const waiter of matched) {
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  }

  private closed(code: number, reason: string): void {
    this.closedWith = new SocketClosed(code, reason);
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(this.closedWith);
    }
    const listeners = this.closeListeners;
    this.closeListeners = [];
    for (const listener of listeners) listener();
  }
}

/** A pause that lets the connections' messages arrive meanwhile (k6's sleep would block them). */
export function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
