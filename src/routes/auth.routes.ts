import { Router } from 'express';
import { login, logout, refresh, signup } from '../controllers/auth.controller.js';

/** Accounts: sign up, log in, log out (session cookies). Who you are: GET /me. */
export const authRoutes: Router = Router();

authRoutes.post('/signup', signup); // create an account; sets the session cookies
authRoutes.post('/login', login); // username or email + password; sets the session cookies
authRoutes.post('/refresh', refresh); // access token expired: new session cookies
authRoutes.post('/logout', logout); // ends the login, removes the session cookies
