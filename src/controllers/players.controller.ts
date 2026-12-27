/**
 * Public games and player profiles (HTTP layer, GitHub issue #202). Every route needs a signed-in
 * player (the router's guard) and is rate-limited per player (players.routes.ts).
 */
import type { RequestHandler } from 'express';
import { getPlayer } from '../middlewares/require-player.js';
import * as publicGamesService from '../services/public-games.service.js';
import { gameIdSchema } from '../validators/games.validators.js';
import { profileUsernameSchema, publicGamesQuerySchema } from '../validators/players.validators.js';

/**
 * GET /public-games/:id → 200 the replay of a public game, for anyone signed in; for one of its
 * players any of their games, with youPlayed: true. No analysis.
 * 404 GAME_NOT_FOUND: no such saved game, or a private one you didn't play. 400: a malformed id.
 */
export const getPublicGameHandler: RequestHandler = async (req, res) => {
  const { id } = gameIdSchema.parse(req.params);
  res.json(await publicGamesService.getPublicGame(getPlayer(res).playerId, id));
};

/**
 * GET /players/:username → 200 { username, joinedAt, stats: { human, bot } }.
 * 404 PLAYER_NOT_FOUND: unknown or banned. Any case finds the player.
 */
export const getPlayerProfileHandler: RequestHandler = async (req, res) => {
  const { username } = profileUsernameSchema.parse(req.params);
  res.json(await publicGamesService.getPlayerProfile(username));
};

/**
 * GET /players/:username/public-games?cursor=&limit= → 200 { games, nextCursor }, newest first.
 * 404 PLAYER_NOT_FOUND as above; 400 VALIDATION_ERROR for a bad limit or cursor.
 */
export const listPlayerPublicGamesHandler: RequestHandler = async (req, res) => {
  const { username } = profileUsernameSchema.parse(req.params);
  const { limit, cursor } = publicGamesQuerySchema.parse(req.query);
  res.json(
    await publicGamesService.listPublicGamesOf(username, { limit, ...(cursor && { cursor }) }),
  );
};
