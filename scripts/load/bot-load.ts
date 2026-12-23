/**
 * Bot-game load test (GitHub issue #63): do games against the computer slow down games between
 * people? Run it against a production-like instance (the same EC2 type, its own database), never
 * against production: it signs up throwaway accounts and plays real games.
 *
 *   npx tsx scripts/load/bot-load.ts --api http://<host>:3000 --origin https://chess.quadtekk.in
 *
 * Two phases of --seconds each:
 *   1. baseline: --human-games games between two throwaway accounts, a move every --move-every-ms;
 *   2. loaded:   the same, plus --bot-games games against the computer at --bot-level (top level
 *                by default), so the engine pool is full.
 * It reports the human move round trip (sent → the server's new state) for each phase as
 * p50 / p95 / p99, how long the computer took to answer, and whether the p95 rose by less than
 * the target (50 ms). Watch the server's CPU meanwhile, on the server:
 *   top -b -d 5 | grep -E 'node|stockfish'
 * Record the results and the instance type in docs/bot-capacity.md.
 *
 * The server must allow the --origin (its ALLOWED_ORIGINS) and have bot games on.
 */
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Chess } from 'chess.js';
import WebSocket from 'ws';

// ── Options ──────────────────────────────────────────────────────────────────

const { values } = parseArgs({
  options: {
    api: { type: 'string' },
    origin: { type: 'string', default: 'http://localhost:5173' },
    'human-games': { type: 'string', default: '4' },
    'bot-games': { type: 'string', default: '3' },
    'bot-level': { type: 'string', default: '8' },
    seconds: { type: 'string', default: '120' },
    'move-every-ms': { type: 'string', default: '1500' },
    'target-ms': { type: 'string', default: '50' },
    out: { type: 'string' },
  },
});

if (!values.api) {
  console.error('Usage: npx tsx scripts/load/bot-load.ts --api http://<host>:3000 [options]');
  console.error('Options: --origin, --human-games, --bot-games, --bot-level, --seconds,');
  console.error('         --move-every-ms, --target-ms, --out results.json');
  process.exit(2);
}

const API = values.api.replace(/\/$/, '');
const WS_BASE = API.replace(/^http/, 'ws');
const ORIGIN = values.origin;
const HUMAN_GAMES = Number(values['human-games']);
const BOT_GAMES = Number(values['bot-games']);
const BOT_LEVEL = Number(values['bot-level']);
const PHASE_MS = Number(values.seconds) * 1000;
const MOVE_EVERY_MS = Number(values['move-every-ms']);
const TARGET_MS = Number(values['target-ms']);
const TIME_CONTROL = { initialMs: 600_000, incrementMs: 0 };

// ── Measurements ─────────────────────────────────────────────────────────────

type Phase = 'baseline' | 'loaded';
const humanRoundTrips: Record<Phase, number[]> = { baseline: [], loaded: [] };
const botReplies: number[] = [];
let phase: Phase = 'baseline';
let running = true;
const problems: string[] = [];

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return NaN;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)]!;
}

function summary(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
  };
}

// ── HTTP: throwaway accounts and games ───────────────────────────────────────

interface Account {
  username: string;
  cookie: string;
}

async function call(path: string, init: { method?: string; body?: object; cookie?: string }) {
  const headers: Record<string, string> = { Origin: ORIGIN, 'Content-Type': 'application/json' };
  if (init.cookie) headers.Cookie = init.cookie;
  return fetch(`${API}${path}`, {
    method: init.method ?? 'POST',
    headers,
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
}

/** A new account (better-auth's sign-up), with its session cookie. Retries when rate limited. */
async function signUp(): Promise<Account> {
  const username = `load-${randomBytes(4).toString('hex')}`;
  const body = {
    username,
    name: username,
    email: `${username}@load-test.invalid`,
    password: randomBytes(12).toString('hex'),
  };
  for (let attempt = 1; attempt <= 5; attempt++) {
    const response = await call('/api/auth/sign-up/email', { body });
    if (response.status === 429) {
      await sleep(Number(response.headers.get('retry-after') ?? '5') * 1000);
      continue;
    }
    if (!response.ok) throw new Error(`sign-up: ${response.status} ${await response.text()}`);
    const cookie = response.headers
      .getSetCookie()
      .map((line) => line.split(';')[0]!)
      .filter((pair) => pair.startsWith('qc.session_token='))
      .join('; ');
    if (!cookie) throw new Error('sign-up: no session cookie in the answer');
    return { username, cookie };
  }
  throw new Error('sign-up: still rate limited after 5 tries');
}

async function json<T>(response: Response, what: string): Promise<T> {
  if (!response.ok) throw new Error(`${what}: ${response.status} ${await response.text()}`);
  return (await response.json()) as T;
}

// ── One seat in one game, over the game's WebSocket ──────────────────────────

interface GameState {
  status: 'waiting' | 'active' | 'finished';
  fen: string;
  turn: 'white' | 'black';
  moves: unknown[];
}

/**
 * Plays one colour: on its turn, waits MOVE_EVERY_MS, sends a random legal move and times the
 * round trip to the server's new state. `onState` sees every state (the bot seat's timing).
 * Resolves when the game is over or the test ends.
 */
function playSeat(
  account: Account,
  gameId: string,
  color: 'white' | 'black',
  options: { timeMoves: boolean; onState?: (state: GameState) => void },
): Promise<void> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`${WS_BASE}/ws/games/${gameId}`, {
      headers: { Origin: ORIGIN, Cookie: account.cookie },
    });
    let movedAtPly = -1;
    let sentAt = 0;
    let timer: NodeJS.Timeout | undefined;
    const finish = () => {
      clearTimeout(timer);
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'resign' }));
        socket.close(1000);
      }
      resolve();
    };
    const stopCheck = setInterval(() => {
      if (!running) {
        clearInterval(stopCheck);
        finish();
      }
    }, 250);

    socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as { type: string; game?: GameState; code?: string };
      if (message.type === 'error') problems.push(`${account.username}: ${message.code}`);
      if (message.type !== 'game_state' || !message.game) return;
      const state = message.game;
      options.onState?.(state);
      const ply = state.moves.length;
      // Our move arrived back: the round trip.
      if (sentAt && ply === movedAtPly + 1) {
        if (options.timeMoves) humanRoundTrips[phase].push(performance.now() - sentAt);
        sentAt = 0;
      }
      if (state.status === 'finished') {
        clearInterval(stopCheck);
        finish();
        return;
      }
      if (state.status !== 'active' || state.turn !== color || movedAtPly === ply) return;
      movedAtPly = ply;
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (!running || socket.readyState !== WebSocket.OPEN) return;
        const legal = new Chess(state.fen).moves({ verbose: true });
        const move = legal[Math.floor(Math.random() * legal.length)];
        if (!move) return;
        sentAt = performance.now();
        socket.send(
          JSON.stringify({ type: 'move', from: move.from, to: move.to, promotion: move.promotion }),
        );
      }, MOVE_EVERY_MS);
    });
    socket.on('close', (code) => {
      clearInterval(stopCheck);
      clearTimeout(timer);
      if (running && code !== 1000 && code !== 4000) problems.push(`socket closed ${code}`);
      resolve();
    });
    socket.on('error', (error) => problems.push(`socket: ${error.message}`));
  });
}

/** Two accounts play each other, game after game, until the test ends. */
async function humanPair(white: Account, black: Account) {
  while (running) {
    const game = await json<{ gameId: string }>(
      await call('/games', { cookie: white.cookie, body: { color: 'white' } }),
      'create game',
    );
    await json(await call(`/games/${game.gameId}/join`, { cookie: black.cookie }), 'join game');
    await Promise.all([
      playSeat(white, game.gameId, 'white', { timeMoves: true }),
      playSeat(black, game.gameId, 'black', { timeMoves: true }),
    ]);
  }
}

/** One account plays the computer, game after game, timing each of its answers. */
async function botPlayer(account: Account) {
  while (running) {
    const response = await call('/games/bot', {
      cookie: account.cookie,
      body: { level: BOT_LEVEL, color: 'white', timeControl: TIME_CONTROL },
    });
    if (response.status === 503) {
      problems.push(`bot game refused: ${(await response.text()).slice(0, 120)}`);
      await sleep(5_000);
      continue;
    }
    const game = await json<{ gameId: string }>(response, 'start bot game');
    // The computer plays Black: its answer = from our move's state to its move's state.
    let ourMoveAt = 0;
    await playSeat(account, game.gameId, 'white', {
      timeMoves: false,
      onState: (state) => {
        if (state.status !== 'active') return;
        if (state.turn === 'black') ourMoveAt = performance.now();
        else if (ourMoveAt) {
          botReplies.push(performance.now() - ourMoveAt);
          ourMoveAt = 0;
        }
      },
    });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ── The run ──────────────────────────────────────────────────────────────────

async function main() {
  const catalogue = await json<{ enabled: boolean; engine: { name: string } | null }>(
    await fetch(`${API}/bots`, { headers: { Origin: ORIGIN } }),
    'GET /bots',
  );
  if (!catalogue.enabled) throw new Error('bot games are off on this server (GET /bots)');
  console.log(`Engine: ${catalogue.engine?.name}. Signing up throwaway accounts…`);

  const pairs: [Account, Account][] = [];
  for (let i = 0; i < HUMAN_GAMES; i++) pairs.push([await signUp(), await signUp()]);
  const botAccounts: Account[] = [];
  for (let i = 0; i < BOT_GAMES; i++) botAccounts.push(await signUp());

  console.log(`Baseline: ${HUMAN_GAMES} games between people for ${PHASE_MS / 1000} s…`);
  const humans = pairs.map(([white, black]) => humanPair(white, black));
  await sleep(PHASE_MS);

  phase = 'loaded';
  console.log(`Loaded: the same, plus ${BOT_GAMES} games at level ${BOT_LEVEL}…`);
  const bots = botAccounts.map((account) => botPlayer(account));
  await sleep(PHASE_MS);

  running = false;
  await Promise.all(
    [...humans, ...bots].map((run) => run.catch((e: Error) => problems.push(e.message))),
  );

  const baseline = summary(humanRoundTrips.baseline);
  const loaded = summary(humanRoundTrips.loaded);
  const bot = summary(botReplies);
  const addedP95 = loaded.p95 - baseline.p95;
  const results = {
    at: new Date().toISOString(),
    api: API,
    engine: catalogue.engine?.name,
    options: { HUMAN_GAMES, BOT_GAMES, BOT_LEVEL, PHASE_MS, MOVE_EVERY_MS, TARGET_MS },
    humanMoveRoundTripMs: { baseline, loaded },
    botAnswerMs: bot,
    addedP95Ms: addedP95,
    targetMet: Number.isFinite(addedP95) && addedP95 < TARGET_MS,
    problems: [...new Set(problems)].slice(0, 50),
  };

  const ms = (n: number) => (Number.isFinite(n) ? `${Math.round(n)} ms` : '—');
  console.log('\n| Measure | Count | p50 | p95 | p99 |\n| --- | --- | --- | --- | --- |');
  for (const [label, s] of [
    ['Human move, baseline', baseline],
    ['Human move, with bot games', loaded],
    ['Computer answer', bot],
  ] as const) {
    console.log(`| ${label} | ${s.count} | ${ms(s.p50)} | ${ms(s.p95)} | ${ms(s.p99)} |`);
  }
  console.log(
    `\nAdded p95: ${ms(addedP95)} (target under ${TARGET_MS} ms): ${results.targetMet ? 'MET' : 'NOT MET'}`,
  );
  if (results.problems.length > 0) console.log(`Problems: ${results.problems.join('; ')}`);
  if (values.out) writeFileSync(values.out, JSON.stringify(results, null, 2));
  process.exit(results.targetMet ? 0 : 1);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
});
