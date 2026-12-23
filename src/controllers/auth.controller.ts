/**
 * Accounts controllers (HTTP layer): validate the input, call the service, send the response.
 *
 * The tokens go into httpOnly cookies, never into the response body. The Android app uses the
 * same cookies as the website (its page runs on the website's address, frontend #136).
 */
import type { RequestHandler } from 'express';
import {
  clearSessionCookies,
  readSessionTokens,
  setUserCookies,
} from '../lib/auth/session-cookies.js';
import { UnauthorizedError } from '../lib/errors/index.js';
import * as authService from '../services/auth.service.js';
import { renewTokens } from '../services/refresh-tokens.service.js';
import { loginSchema, signupSchema } from '../validators/auth.validators.js';

/** POST /auth/signup { username, email, password } → 201 { user } + session cookies */
export const signup: RequestHandler = async (req, res) => {
  const signupDetails = signupSchema.parse(req.body);
  const { user, tokens } = await authService.signup(signupDetails);
  setUserCookies(res, tokens);
  res.status(201).json({ user });
};

/** POST /auth/login { login, password } → 200 { user } + session cookies */
export const login: RequestHandler = async (req, res) => {
  const loginCredentials = loginSchema.parse(req.body);
  const { user, tokens } = await authService.login(loginCredentials);
  setUserCookies(res, tokens);
  res.json({ user });
};

/**
 * POST /auth/refresh (requires a refresh token) → 204 + new session cookies.
 * 401 if the refresh token is missing or no good: log in again.
 */
export const refresh: RequestHandler = async (req, res) => {
  const { refresh: refreshToken } = readSessionTokens(req.headers.cookie);
  if (!refreshToken) throw new UnauthorizedError('Not logged in', { code: 'MISSING_TOKEN' });
  setUserCookies(res, await renewTokens(refreshToken));
  res.status(204).end();
};

/**
 * POST /auth/logout → 204: the refresh token row (this device's) is deleted and the session
 * cookies are removed.
 */
export const logout: RequestHandler = async (req, res) => {
  clearSessionCookies(res); // first: also if the database can't be reached
  await authService.logout(readSessionTokens(req.headers.cookie));
  res.status(204).end();
};
