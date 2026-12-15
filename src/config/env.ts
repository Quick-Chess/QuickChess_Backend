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
 * Rule for the rest of the codebase: never read `process.env` directly — import `env` from here.
 *
 * Adding a new variable = add one line to `envSchema` (+ document it in .env.example, and give
 * it a test value in tests/setup-env.ts).
 */
import dotenv from 'dotenv';
import { z } from 'zod';

// ── 1. Load the file ─────────────────────────────────────────────────────────
// A variable already set (by the shell, the server, or tests/setup-env.ts) is not replaced.
dotenv.config({ path: '.env', quiet: true });

// ── 2. Schema ────────────────────────────────────────────────────────────────

// A duration such as 15m or 7d.
const ttl = z
  .string()
  .trim()
  .regex(/^\d+[smhd]$/, 'Must be a number followed by s, m, h or d, e.g. 7d');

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
  // Where this copy of the app runs: 'development' (a developer's computer, on the shared TEST
  // database) or 'production' (EC2). Decides which database it accepts (db/environment.ts),
  // whether logs are saved in the database, and the size of the connection pool.
  APP_ENV: z.enum(['development', 'production']),

  // The port the HTTP server listens on (on all of the machine's addresses).
  PORT: z.coerce.number().int().min(1).max(65535),

  // How many games the server holds at once: waiting, being played, or finished and still in
  // their rematch window. At the limit, creating a game is refused (503 TOO_MANY_LIVE_GAMES).
  MAX_LIVE_GAMES: z.coerce.number().int().min(1),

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

  // The Postgres database (Neon): accounts, finished games, logs.
  DATABASE_URL: z.string().trim().min(1),

  // Secret used to sign access and refresh tokens (JWTs). Random, at least 32 characters.
  JWT_SECRET: z.string().min(32, 'Must be at least 32 characters'),
  // How long each token is valid: number + s/m/h/d. The refresh token's time starts again on
  // every renewal, so this is how long a user can stay away without being logged out.
  ACCESS_TOKEN_TTL: ttl,
  REFRESH_TOKEN_TTL: ttl,
});

export type Env = z.infer<typeof envSchema>;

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

  return Object.freeze(result.data);
}

export const env = parseEnv(process.env);
