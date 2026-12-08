/**
 * Environment configuration — the single source of truth for runtime settings.
 *
 * Responsibilities:
 *   1. Load .env files into process.env (dotenv).
 *   2. Validate + coerce every variable against a schema (zod).
 *   3. Expose one typed, frozen `env` object.
 *
 * Rule for the rest of the codebase: never read `process.env` directly — import `env` from here.
 *
 * Adding a new variable = add one line to `envSchema` (+ document it in .env.example).
 */
import dotenv from 'dotenv';
import { z } from 'zod';

// ── 1. Load files ────────────────────────────────────────────────────────────
// Order matters: the FIRST file that defines a key wins, and real OS env vars beat both.
//   .env.local → personal, machine-specific overrides (gitignored)
//   .env       → shared local defaults (gitignored; copied from .env.example)
// In production, files usually don't exist and the platform injects real env vars.
// Tests skip the files entirely, so they give the same result on every machine.
if (process.env.NODE_ENV !== 'test') {
  dotenv.config({ path: ['.env.local', '.env'], quiet: true });
}

// ── 2. Schema ────────────────────────────────────────────────────────────────

// Dummy JWT secret so the app runs locally without setup. It is public (it's in the code),
// so the app refuses to start in production with it.
export const DUMMY_JWT_SECRET = 'dummy-jwt-secret-for-local-dev-only-change-me';

// Everything in process.env is a string (or undefined). The schema turns strings
// into real types and rejects bad values.
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),

  HOST: z.string().min(1).default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),

  // Which browser origins may call the API. Comma-separated list, or "*" for any.
  // Unset → "*" outside production, no cross-origin access in production (safe default).
  CORS_ORIGINS: z
    .string()
    .optional()
    .transform((value) =>
      value
        ?.split(',')
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),

  // Which proxies in front of the app may be trusted for X-Forwarded-* headers
  // (real client IP, https). Passed straight to Express's "trust proxy" setting.
  //   false (default) → no proxy; ignore X-Forwarded-* (safe when exposed directly)
  //   1, 2, ...       → trust that many proxies in front of the app (usually 1)
  //   true            → trust everything (avoid: lets clients fake their IP)
  TRUST_PROXY: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^(true|false|\d+)$/, 'Must be true, false, or a number like 1')
    .default('false')
    .transform((value) => {
      if (value === 'true') return true;
      if (value === 'false') return false;
      return Number(value);
    }),

  // The Postgres database (Neon): accounts and finished games. Required: without it nobody
  // can sign up or log in. (Tests set a placeholder and keep their data in memory.)
  DATABASE_URL: z
    .string({ error: 'Required: the Postgres connection string (see .env.example)' })
    .trim()
    .min(1),
  // Most database connections the server keeps open at once.
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),

  // Secret used to sign login tokens (JWTs). At least 32 characters; random in real deployments.
  JWT_SECRET: z.string().min(32, 'Must be at least 32 characters').default(DUMMY_JWT_SECRET),
  // How long a login token is valid: number + s/m/h/d, e.g. 7d.
  JWT_TTL: z
    .string()
    .trim()
    .regex(/^\d+[smhd]$/, 'Must be a number followed by s, m, h or d, e.g. 7d')
    .default('7d'),

  // Optional: when unset, the logger picks a sensible default based on NODE_ENV.
  LOG_LEVEL: z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'silent']).optional(),
  LOG_FORMAT: z.enum(['pretty', 'json']).optional(),
});

export type Env = z.infer<typeof envSchema>;

// ── 3. Parse ─────────────────────────────────────────────────────────────────
/**
 * Validate any env-like object. Exported so tests can check parsing rules with
 * made-up values, without touching the real process.env.
 */
export function parseEnv(source: NodeJS.ProcessEnv): Readonly<Env> {
  // Treat blank values (`KEY=` in a .env file) as "not set", so they fall back to defaults
  // instead of failing validation as an empty string.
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

  if (result.data.NODE_ENV === 'production' && result.data.JWT_SECRET === DUMMY_JWT_SECRET) {
    throw new Error('Invalid environment configuration:\nJWT_SECRET must be changed in production');
  }

  return Object.freeze(result.data);
}

export const env = parseEnv(process.env);

// Small derived helpers so call sites read naturally: `if (isProduction) ...`
export const isProduction = env.NODE_ENV === 'production';
export const isTest = env.NODE_ENV === 'test';
