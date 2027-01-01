/**
 * Environment configuration — the single source of truth for runtime settings.
 *
 *   1. Load .env into process.env (dotenv).
 *   2. Validate every variable against a schema (zod).
 *   3. Expose one typed, frozen `env` object.
 *
 * Every variable is required and has no default: the code behaves the same everywhere, only the
 * values differ (your machine's .env, the server's .env). A missing or blank one stops the
 * server at startup, naming it. .env.example lists them all.
 *
 * Exception: the WebSocket limits (WS_*, MAX_SPECTATORS_PER_GAME), the sign-in limits
 * (RATE_LIMIT_*), the email settings (AWS_*, MAIL_FROM: no defaults, email is off without them)
 * and the chess engine settings (BOT_*, STOCKFISH_PATH) are optional, with defaults in the schema below (user's
 * choice: they are tuning values that rarely differ between machines, and a server without
 * Stockfish simply has no bot games). A
 * value that is set must still be valid.
 *
 * The one exception is the database, which comes from exactly ONE of two variables:
 *   USE_TEST_DATABASE=true  → the shared, public test database (db/test_db.config.ts): contributors
 *   DATABASE_URL=…          → any other Postgres: production on EC2, or your own
 * Both or neither stops the server. The rest of the app uses `env.databaseUrl` and
 * `env.databaseTarget` and never reads either variable or the test config itself.
 *
 * Rule for the rest of the codebase: never read `process.env` directly — import `env` from here.
 *
 * Adding a new variable = add one line to `envSchema` (+ document it in .env.example, and give
 * it a test value in tests/setup-env.ts).
 */
import dotenv from 'dotenv';
import { z } from 'zod';
import { TEST_DB_CONNECTION_URL } from '../db/test_db.config.js';

// ── 1. Load the file ─────────────────────────────────────────────────────────
// A variable already set (by the shell, the server, or tests/setup-env.ts) is not replaced.
dotenv.config({ path: '.env', quiet: true });

// ── 2. Schema ────────────────────────────────────────────────────────────────

// One web page origin: scheme + host (+ port), nothing else, e.g. https://chess.example.com.
const origin = z
  .string()
  .trim()
  .refine(
    (value) => URL.canParse(value) && new URL(value).origin === value,
    'Must be an origin like https://chess.example.com (no path, no trailing slash)',
  );

// Everything in process.env is a string (or undefined). The schema turns strings
// into real types and rejects bad values.
const envSchema = z.object({
  // The port the HTTP server listens on (on all of the machine's addresses).
  PORT: z.coerce.number().int().min(1).max(65535),

  // How many proxies in front of this server add to X-Forwarded-For (GitHub issue #6): 1 behind
  // nginx (production), 0 when nothing adds to it (your machine; the end-to-end tests, whose HTTPS
  // proxy passes headers on unchanged). The client's IP is the address that many hops back in
  // X-Forwarded-For (lib/client-ip.ts); with 0 the header is ignored. Never more than the real
  // number: a client could then pick its own IP.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0),

  // How many games the server holds at once: waiting or being played (a finished game leaves
  // memory at once, #177). At the limit, creating a game is refused (503 TOO_MANY_LIVE_GAMES).
  MAX_LIVE_GAMES: z.coerce.number().int().min(1),

  // WebSocket limits (GitHub issue #1), per connection: each message spends one of
  // WS_MESSAGE_BURST allowances, which refill at WS_MESSAGES_PER_SECOND. A message with none left
  // is dropped and answered with RATE_LIMITED (at most once a second); that many warnings within a
  // minute (WS_STRIKES_BEFORE_CLOSE) closes the connection with 4429.
  WS_MESSAGES_PER_SECOND: z.coerce.number().positive().default(10),
  WS_MESSAGE_BURST: z.coerce.number().int().min(1).default(20),
  WS_STRIKES_BEFORE_CLOSE: z.coerce.number().int().min(1).default(3),
  // Per player: open WebSocket connections at once (one per game tab). One more is closed with 4429.
  WS_MAX_CONNECTIONS_PER_PLAYER: z.coerce.number().int().min(1).default(10),
  // Per public game: people watching at once (GitHub issue #201), each counted once however many
  // tabs they have open. One more is closed with 4430.
  MAX_SPECTATORS_PER_GAME: z.coerce.number().int().min(1).default(50),

  // Sign-in and sign-up limits per IP address (GitHub issue #5, better-auth's limiter in
  // auth/auth.ts): this many attempts in a row, per route; the count starts again after 15
  // minutes (sign-in) or an hour (sign-up) without an attempt. One more before that → 429. The end-to-end tests set them high: all their browsers share one
  // address.
  RATE_LIMIT_SIGN_IN: z.coerce.number().int().min(1).default(10),
  RATE_LIMIT_SIGN_UP: z.coerce.number().int().min(1).default(5),
  // Codes entered to verify an email, right or wrong, per minute (#18). The end-to-end tests verify
  // every account from one address, so they set it high.
  RATE_LIMIT_VERIFY_EMAIL: z.coerce.number().int().min(1).default(3),

  // The chess engine for bot games (GitHub issue #59, src/engine/). All optional: without
  // STOCKFISH_PATH the engine is unavailable and the server runs as before.
  // stockfish → the real engine (STOCKFISH_PATH); fake → a scripted engine for development and
  // the end-to-end tests, allowed only with USE_TEST_DATABASE=true (checked below), so
  // production can't run it.
  BOT_ENGINE: z
    .enum(['stockfish', 'fake'], { error: 'Must be stockfish or fake' })
    .default('stockfish'),
  // The Stockfish binary's full path: what scripts/install-stockfish.sh prints (#63).
  STOCKFISH_PATH: z.string().trim().min(1).optional(),
  // Stockfish processes at most (each uses one CPU core while it thinks). Raised only after the
  // load test (#63) shows human games stay fast.
  BOT_ENGINE_POOL_SIZE: z.coerce.number().int().min(1).max(16).default(1),
  // Each process's hash table, in MB.
  BOT_ENGINE_HASH_MB: z.coerce.number().int().min(1).max(1024).default(16),
  // How long a request may wait for a free process before "the computer is busy".
  BOT_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(3000),
  // The longest any search may think; longer requests are capped.
  BOT_MAX_MOVETIME_MS: z.coerce.number().int().min(50).max(10_000).default(1500),
  // A hint's think time (#142): full strength, this long, after every bot move in the queue.
  BOT_HINT_MOVETIME_MS: z.coerce.number().int().min(50).max(5000).default(300),
  // Bot games (#62): off until the engine is installed on the server (#63). Off → POST /games/bot
  // answers 503 BOT_UNAVAILABLE and GET /bots says enabled: false.
  BOT_GAMES_ENABLED: z
    .string()
    .trim()
    .pipe(z.enum(['true', 'false'], { error: 'Must be true or false' }))
    .default('false')
    .transform((value) => value === 'true'),
  // Bot games being played at once, at most (each needs engine time). One more → 503 BOT_BUSY.
  MAX_BOT_GAMES: z.coerce.number().int().min(1).max(1000).default(3),
  // Bot games (#61): a player away from their bot game this long loses it ('disconnected'). It
  // replaces the 60-second rule of games between people, so switching tabs during practice
  // doesn't lose the game; the player's clock keeps running meanwhile.
  BOT_ABANDON_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3_600_000).default(300_000),
  // Play (#242): how long a search for an opponent lasts before it is removed ("No opponent
  // found"). End-to-end tests set it short.
  PLAY_SEARCH_TIMEOUT_MS: z.coerce.number().int().min(1000).max(3_600_000).default(300_000),
  // Fake engine only (end-to-end tests, #60): the bot's moves in order, as long as they are
  // legal, then the first legal move. "e7e5,d8h4" mates a player who opens f3, g4 (Fool's mate).
  BOT_FAKE_LINE: z
    .string()
    .trim()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((move) => move.trim())
        .filter(Boolean),
    )
    .pipe(
      z.array(
        z.string().regex(/^[a-h][1-8][a-h][1-8][qrbn]?$/, {
          error: 'Must be UCI moves separated by commas, e.g. e7e5,d8h4',
        }),
      ),
    ),

  // The web pages (origins) allowed to use the API with the player's cookies. Comma-separated.
  CORS_ORIGINS: z
    .string()
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    )
    .pipe(z.array(origin).min(1)),

  // The oldest Android app version (its versionName, e.g. 1.4.0) the API still serves (GitHub
  // issue #100). Older apps get 426 UPGRADE_REQUIRED and are asked to update. Not set: every
  // version is served. Raise it only AFTER the new APK is released.
  MIN_ANDROID_VERSION: z
    .string()
    .trim()
    .regex(/^\d{1,5}\.\d{1,5}\.\d{1,5}$/, 'Must be a version like 1.4.0')
    .optional(),
  // Where an app that is too old downloads the current APK.
  ANDROID_DOWNLOAD_URL: z
    .url()
    .default(
      'https://github.com/Quick-Chess/QuickChess_Frontend/releases/latest/download/quickchess.apk',
    ),

  // The deployed commit, shown on the Insights page (GitHub issue #106), e.g. set by the deploy
  // script: GIT_COMMIT=$(git rev-parse --short HEAD). Not set: "unknown".
  GIT_COMMIT: z
    .string()
    .trim()
    .regex(/^[0-9a-f]{7,40}$/i, 'Must be a git commit hash')
    .optional(),

  // The database: exactly one of these two (checked below, in withDatabase).
  // true → the shared test database; false or unset → DATABASE_URL.
  USE_TEST_DATABASE: z
    .string()
    .trim()
    .pipe(z.enum(['true', 'false'], { error: 'Must be true or false' }))
    .optional(),
  // Any other Postgres database (Neon in production): accounts, finished games, logs.
  DATABASE_URL: z.string().trim().min(1).optional(),

  // better-auth (GitHub issues #130, #131, src/auth/auth.ts): every session, players' and admins'.
  // Its secret signs its cookies: random, at least 32 characters.
  BETTER_AUTH_SECRET: z.string().min(32, 'Must be at least 32 characters'),
  // This backend's public address, which better-auth builds its own links with, e.g.
  // https://chess-api.example.com (production) or http://localhost:3000 (your machine).
  BETTER_AUTH_URL: origin,

  // The default admin (GitHub issue #133, services/default-admin.service.ts): created at startup
  // with role 'admin' when no account has this username or email yet; never changed afterwards
  // (a password changed later is not reset). The sign-up rules apply, except that reserved names
  // such as "admin" are allowed; checked at startup.
  ADMIN_USERNAME: z.string().trim().min(1),
  ADMIN_EMAIL: z.string().trim().min(1),
  ADMIN_PASSWORD: z.string().min(1),

  // Email through AWS SES (GitHub issue #134, services/email.service.ts). No defaults, and never
  // a reason not to start: with any of the four missing, emails are logged, not sent.
  // The region where the sender's domain is verified in SES, e.g. ap-south-1.
  AWS_REGION: z.string().trim().optional(),
  // An IAM user's access key allowed to ses:SendEmail (not SES's SMTP credentials).
  AWS_ACCESS_KEY_ID: z.string().trim().optional(),
  AWS_SECRET_ACCESS_KEY: z.string().trim().optional(),
  // The sender: an address of a domain verified in SES.
  MAIL_FROM: z.string().trim().optional(),
  // The end-to-end tests and contributors, who have no inbox to read the code from (GitHub issue
  // #18): every email verification code is this one instead of a random one. Allowed only with
  // USE_TEST_DATABASE=true (checked below), so production can't run with it.
  TEST_VERIFICATION_CODE: z
    .string()
    .trim()
    .regex(/^\d{6}$/, 'Must be 6 digits')
    .optional(),
});

/**
 * Which database the app uses:
 *   'test'       → the shared, public test database (USE_TEST_DATABASE=true). Logs are not saved
 *                  in it and the connection pool is small (see db/client.ts, logs.service.ts).
 *   'configured' → the database in DATABASE_URL (production, or a contributor's own).
 */
export type DatabaseTarget = 'test' | 'configured';

type ParsedEnv = z.infer<typeof envSchema>;

export type Env = Omit<ParsedEnv, 'USE_TEST_DATABASE' | 'DATABASE_URL'> & {
  /** The connection string the app connects with. */
  databaseUrl: string;
  databaseTarget: DatabaseTarget;
};

const DATABASE_CHOICE =
  'Set exactly one: USE_TEST_DATABASE=true (the shared test database, for contributors) or ' +
  'DATABASE_URL=postgresql://… (production, or your own Postgres). See .env.example.';

/** Check the database choice and resolve it; an error message when it's not exactly one. */
function withDatabase(parsed: ParsedEnv): Env | string {
  const { USE_TEST_DATABASE, DATABASE_URL, ...rest } = parsed;
  const useTest = USE_TEST_DATABASE === 'true';

  if (useTest && DATABASE_URL !== undefined) {
    return `USE_TEST_DATABASE=true and DATABASE_URL are both set. ${DATABASE_CHOICE}`;
  }
  if (useTest) return { ...rest, databaseUrl: TEST_DB_CONNECTION_URL, databaseTarget: 'test' };
  if (DATABASE_URL !== undefined) {
    return { ...rest, databaseUrl: DATABASE_URL, databaseTarget: 'configured' };
  }
  return `No database: neither USE_TEST_DATABASE=true nor DATABASE_URL is set. ${DATABASE_CHOICE}`;
}

// ── 3. Parse ─────────────────────────────────────────────────────────────────
/**
 * Validate any env-like object. Exported so tests can check parsing rules with
 * made-up values, without touching the real process.env.
 */
export function parseEnv(source: NodeJS.ProcessEnv): Readonly<Env> {
  // A blank value (`KEY=` in .env) counts as missing.
  const withoutBlanks: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && value.trim() !== '') {
      withoutBlanks[key] = value;
    }
  }

  const result = envSchema.safeParse(withoutBlanks);

  if (!result.success) {
    // Throw instead of process.exit(): the caller (bootstrap or a test) decides what to do.
    // Uncaught at startup, this still crashes the process with a clear message — fail fast.
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(result.error)}`);
  }

  const resolved = withDatabase(result.data);
  if (typeof resolved === 'string') {
    throw new Error(`Invalid environment configuration:\n✖ ${resolved}`);
  }
  // The fake engine plays the first legal move: never on a server with real players.
  if (resolved.BOT_ENGINE === 'fake' && resolved.databaseTarget !== 'test') {
    throw new Error(
      'Invalid environment configuration:\n✖ BOT_ENGINE=fake is allowed only with ' +
        'USE_TEST_DATABASE=true (development and the end-to-end tests).',
    );
  }
  if (resolved.BOT_FAKE_LINE.length > 0 && resolved.BOT_ENGINE !== 'fake') {
    throw new Error(
      'Invalid environment configuration:\n✖ BOT_FAKE_LINE needs BOT_ENGINE=fake (end-to-end tests only).',
    );
  }
  // Everyone would know the code: never on a server with real players.
  if (resolved.TEST_VERIFICATION_CODE !== undefined && resolved.databaseTarget !== 'test') {
    throw new Error(
      'Invalid environment configuration:\n✖ TEST_VERIFICATION_CODE is allowed only with ' +
        'USE_TEST_DATABASE=true (development and the end-to-end tests).',
    );
  }
  return Object.freeze(resolved);
}

export const env = parseEnv(process.env);
