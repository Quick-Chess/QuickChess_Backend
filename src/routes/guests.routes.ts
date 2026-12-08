import { Router } from 'express';
import { createGuest } from '../controllers/guests.controller.js';

/** Playing without an account. Who you are: GET /me. */
export const guestsRoutes: Router = Router();

guestsRoutes.post('/', createGuest); // "play as guest": a new guest and its token
