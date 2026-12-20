/**
 * Accounts controllers (HTTP layer): validate the input, call the service, send the response.
 *
 * Websites: the tokens go into httpOnly cookies, never into the response body.
 * The mobile apps (header X-QuickChess-Client, GitHub issue #99): the bundled app's page can't
 * use the API's cookies, so the tokens come in the body ({ tokens }) and the app keeps them in
 * the phone's secure storage; refresh and logout take the refresh token in the body. No cookie
 * is ever set for an app.
 */
import type { Request, RequestHandler, Response } from 'express';
import { CLIENT_HEADER, readAppClient } from '../lib/auth/app-client.js';
import {
  clearSessionCookies,
  readSessionTokens,
  setUserCookies,
  type UserTokens,
} from '../lib/auth/session-cookies.js';
import { ACCESS_TOKEN_TTL_MS } from '../lib/auth/tokens.js';
import { UnauthorizedError } from '../lib/errors/index.js';
import * as authService from '../services/auth.service.js';
import { renewTokens } from '../services/refresh-tokens.service.js';
import { appRefreshSchema, loginSchema, signupSchema } from '../validators/auth.validators.js';

/** What an app receives instead of cookies. */
interface AppTokens extends UserTokens {
  /** When the access token runs out (ISO date): renew a little before. */
  accessTokenExpiresAt: string;
}

function isApp(req: Request): boolean {
  return readAppClient(req.headers[CLIENT_HEADER]) !== undefined;
}

function buildAppTokens(tokens: UserTokens): AppTokens {
  return {
    ...tokens,
    accessTokenExpiresAt: new Date(Date.now() + ACCESS_TOKEN_TTL_MS).toISOString(),
  };
}

/** Websites: cookies. Apps: the tokens, to put next to the rest of the body. */
function handOver(app: boolean, res: Response, tokens: UserTokens): { tokens?: AppTokens } {
  if (app) return { tokens: buildAppTokens(tokens) };
  setUserCookies(res, tokens);
  return {};
}

/** POST /auth/signup { username, email, password } → 201 { user } + session cookies (app: + tokens) */
export const signup: RequestHandler = async (req, res) => {
  const app = isApp(req); // first: a bad client header is a 400 before anything else
  const signupDetails = signupSchema.parse(req.body);
  const { user, tokens } = await authService.signup(signupDetails);
  res.status(201).json({ user, ...handOver(app, res, tokens) });
};

/** POST /auth/login { login, password } → 200 { user } + session cookies (app: + tokens) */
export const login: RequestHandler = async (req, res) => {
  const app = isApp(req); // first: a bad client header is a 400 before anything else
  const loginCredentials = loginSchema.parse(req.body);
  const { user, tokens } = await authService.login(loginCredentials);
  res.json({ user, ...handOver(app, res, tokens) });
};

/**
 * POST /auth/refresh (requires a refresh token) → 204 + new session cookies.
 * Apps: { refreshToken } → 200 { tokens }.
 * 401 if the refresh token is missing or no good: log in again.
 */
export const refresh: RequestHandler = async (req, res) => {
  if (isApp(req)) {
    const { refreshToken } = appRefreshSchema.parse(req.body);
    res.json({ tokens: buildAppTokens(await renewTokens(refreshToken)) });
    return;
  }
  const { refresh: refreshToken } = readSessionTokens(req.headers.cookie);
  if (!refreshToken) throw new UnauthorizedError('Not logged in', { code: 'MISSING_TOKEN' });
  setUserCookies(res, await renewTokens(refreshToken));
  res.status(204).end();
};

/**
 * POST /auth/logout → 204: the refresh token row (this device's) is deleted and the session
 * cookies are removed. Apps: { refreshToken } in the body; the app then deletes its tokens.
 */
export const logout: RequestHandler = async (req, res) => {
  if (isApp(req)) {
    const { refreshToken } = appRefreshSchema.parse(req.body);
    await authService.logout({ refresh: refreshToken });
    res.status(204).end();
    return;
  }
  clearSessionCookies(res); // first: also if the database can't be reached
  await authService.logout(readSessionTokens(req.headers.cookie));
  res.status(204).end();
};
