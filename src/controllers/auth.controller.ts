/**
 * Accounts controllers (HTTP layer): validate the input, call the service, send the response.
 */
import type { RequestHandler } from 'express';
import * as authService from '../services/auth.service.js';
import { loginBody, signupBody } from '../validators/auth.validators.js';

/** POST /auth/signup { username, email, password } → 201 { user, token } */
export const signup: RequestHandler = async (req, res) => {
  const input = signupBody.parse(req.body);
  res.status(201).json(await authService.signup(input));
};

/** POST /auth/login { login, password } → 200 { user, token } */
export const login: RequestHandler = async (req, res) => {
  const input = loginBody.parse(req.body);
  res.json(await authService.login(input));
};
