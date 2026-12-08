/**
 * Guests controllers (HTTP layer): call the service, send the response.
 */
import type { RequestHandler } from 'express';
import * as guestsService from '../services/guests.service.js';

/** POST /guests → 201 { guestId, name, createdAt, token } */
export const createGuest: RequestHandler = (_req, res) => {
  res.status(201).json(guestsService.createGuest());
};
