import { Router } from 'express';
import { login, signup } from '../controllers/auth.controller.js';

/** Accounts: sign up and log in. Both return a login token. Who you are: GET /me. */
export const authRoutes: Router = Router();

authRoutes.post('/signup', signup); // create an account, get a login token
authRoutes.post('/login', login); // username or email + password → a login token
