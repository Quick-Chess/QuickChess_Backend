/**
 * Validation style: each controller checks its own input with `schema.parse(...)`.
 * If the input is wrong, parse throws, and the error handler replies 400 VALIDATION_ERROR.
 *
 * Exercised through a real Express app with a throwaway "games" resource.
 */
import { describe, expect, it } from '@jest/globals';
import { Router, type RequestHandler } from 'express';
import { request } from '../../support/request.js';
import { z } from 'zod';
import { createApp } from '../../../src/app.js';

// ── a tiny fake resource, written the way real controllers will be ───────────
const createGameSchema = z.object({
  playerName: z.string().min(1),
  minutes: z.number().positive(),
  moves: z.array(z.string()).default([]),
});
const updateGameSchema = z.object({ playerName: z.string().min(1) });
const idSchema = z.object({ id: z.uuid({ error: 'Must be a valid UUID' }) });
const paginationSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const createGame: RequestHandler = (req, res) => {
  const game = createGameSchema.parse(req.body);
  res.status(201).json(game);
};

const listGames: RequestHandler = (req, res) => {
  const { page, limit } = paginationSchema.parse(req.query);
  res.json({ page, limit, pageType: typeof page });
};

const updateGame: RequestHandler = (req, res) => {
  const { id } = idSchema.parse(req.params);
  const { playerName } = updateGameSchema.parse(req.body);
  res.json({ id, playerName });
};

const router = Router();
router.post('/games', createGame);
router.get('/games', listGames);
router.patch('/games/:id', updateGame);

const app = createApp({ router });
const VALID_ID = '3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f';

// ─────────────────────────────────────────────────────────────────────────────
describe('validation with schema.parse()', () => {
  describe('body', () => {
    it('gives the controller valid input, with defaults applied', async () => {
      const res = await request(app).post('/games').send({ playerName: 'Alice', minutes: 5 });

      expect(res.status).toBe(201);
      expect(res.body).toEqual({ playerName: 'Alice', minutes: 5, moves: [] });
    });

    it('drops unknown keys (clients cannot sneak in extra fields)', async () => {
      const res = await request(app)
        .post('/games')
        .send({ playerName: 'Alice', minutes: 5, isAdmin: true, id: 'hacked' });

      expect(res.status).toBe(201);
      expect(res.body).not.toHaveProperty('isAdmin');
      expect(res.body).not.toHaveProperty('id');
    });

    it('rejects bad input with 400 and one issue per problem', async () => {
      const res = await request(app).post('/games').send({ playerName: '', minutes: -5 });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(res.body.error.details).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: 'playerName' }),
          expect.objectContaining({ path: 'minutes' }),
        ]),
      );
    });

    it('reports nested paths (e.g. moves.1)', async () => {
      const res = await request(app)
        .post('/games')
        .send({ playerName: 'Alice', minutes: 5, moves: ['e4', 42] });

      expect(res.body.error.details).toEqual([expect.objectContaining({ path: 'moves.1' })]);
    });

    it('rejects a missing body, naming "body" as the problem', async () => {
      const res = await request(app).post('/games');

      expect(res.status).toBe(400);
      expect(res.body.error.details).toEqual([expect.objectContaining({ path: 'body' })]);
    });

    it('rejects a non-JSON body (e.g. a form) the same way', async () => {
      const res = await request(app).post('/games').type('form').send('playerName=Alice&minutes=5');

      expect(res.status).toBe(400);
      expect(res.body.error.details).toEqual([expect.objectContaining({ path: 'body' })]);
    });
  });

  describe('query', () => {
    it('turns "3" into the number 3 and applies defaults', async () => {
      const withValues = await request(app).get('/games?page=3&limit=50');
      const withDefaults = await request(app).get('/games');

      expect(withValues.body).toEqual({ page: 3, limit: 50, pageType: 'number' });
      expect(withDefaults.body).toEqual({ page: 1, limit: 20, pageType: 'number' });
    });

    it('rejects out-of-range values', async () => {
      const res = await request(app).get('/games?page=0&limit=1000');

      expect(res.status).toBe(400);
      expect(res.body.error.details.map((issue: { path: string }) => issue.path).sort()).toEqual([
        'limit',
        'page',
      ]);
    });
  });

  describe('params + body', () => {
    it('accepts a valid id and body', async () => {
      const res = await request(app).patch(`/games/${VALID_ID}`).send({ playerName: 'Bob' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ id: VALID_ID, playerName: 'Bob' });
    });

    it('a broken URL encoding (e.g. %E0) → 400 MALFORMED_URL, not a 500', async () => {
      const res = await request(app).patch('/games/%E0').send({ playerName: 'Bob' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('MALFORMED_URL');
    });

    it('stops at the first part that fails (here: the id)', async () => {
      const res = await request(app).patch('/games/not-a-uuid').send({ playerName: '' });

      expect(res.status).toBe(400);
      expect(res.body.error.details).toEqual([{ path: 'id', message: 'Must be a valid UUID' }]);
    });
  });
});
