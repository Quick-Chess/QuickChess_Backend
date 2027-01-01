/**
 * Deleting an account (GitHub issue #17) on a real Postgres (PGlite, every migration applied),
 * through the whole app with better-auth on the Drizzle adapter: the rows that go (the user, by
 * cascade its password account and sessions, its games against the computer and their moves),
 * the games kept for the opponents as they are (the user id cleared by `on delete set null`, #232),
 * and what the opponents still see (their record, the public replay, no profile).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { createAuth, createDrizzleAuthDatabase, setAuth } from '../../src/auth/auth.js';
import {
  getGamesRepository,
  postgresGamesRepository,
  setGamesRepository,
} from '../../src/repositories/games.repository.js';
import { gameManager } from '../../src/services/game-manager.js';
import { finishedGame, moveRows } from '../support/db-rows.js';
import { request } from '../support/request.js';
import { markEmailVerified } from '../support/test-auth.js';
import { useTestDatabase, type TestDatabase } from '../support/test-database.js';

let database: TestDatabase;
let app: Express;
let memoryRepository: ReturnType<typeof getGamesRepository>;

beforeAll(async () => {
  database = await useTestDatabase();
  setAuth(createAuth(createDrizzleAuthDatabase(database.db)));
  memoryRepository = getGamesRepository();
  setGamesRepository(postgresGamesRepository);
  app = createApp();
}, 60_000);
beforeEach(async () => {
  await database.empty();
  gameManager.clear();
});
afterAll(async () => {
  gameManager.clear();
  setGamesRepository(memoryRepository);
  await database.close();
});

interface SignedUp {
  id: string;
  name: string;
  cookie: string;
}

/** Sign up and in through better-auth; the session cookie and the account's id. */
async function signUp(name: string): Promise<SignedUp> {
  const email = `${name}@example.com`;
  await request(app)
    .post('/api/auth/sign-up/email')
    .send({ username: name, name, email, password: 'password123' })
    .expect(200);
  await markEmailVerified(email);
  const res = await request(app)
    .post('/api/auth/sign-in/username')
    .send({ username: name, password: 'password123' });
  expect(res.status).toBe(200);
  const cookie = ([] as string[])
    .concat(res.headers['set-cookie'] ?? [])
    .find((c) => c.startsWith('qc.session_token='))!
    .split(';')[0]!;
  const [user] = await database.query<{ id: string }>('select id from users where username = $1', [
    name,
  ]);
  return { id: user!.id, name, cookie };
}

const deleteAccount = (player: SignedUp) =>
  request(app).post('/api/auth/delete-user').set('Cookie', player.cookie).send({});

const countWhere = async (table: string, column: string, value: string) =>
  (
    await database.query<{ n: number }>(
      `select count(*)::int as n from ${table} where ${column} = $1`,
      [value],
    )
  )[0]!.n;

const gameRow = async (id: string) =>
  (
    await database.query<{
      white_user_id: string | null;
      white_name: string;
      black_user_id: string | null;
      black_name: string;
      visibility: string;
    }>(
      'select white_user_id, white_name, black_user_id, black_name, visibility from games where id = $1',
      [id],
    )
  )[0];

describe('deleting an account on Postgres', () => {
  it('removes the account, its logins and its computer games; keeps its games against people', async () => {
    const alice = await signUp('alice');
    const bob = await signUp('bob');
    const carol = await signUp('carol');
    const me = { id: alice.id, name: 'alice' };
    const repo = getGamesRepository();
    // Alice White v Bob (public, Bob lost), Carol v Alice Black, Alice v the computer, Bob v Carol.
    const againstBob = finishedGame(
      me,
      { id: bob.id, name: 'bob' },
      { visibility: 'public', winner: 'white' },
    );
    const againstCarol = finishedGame({ id: carol.id, name: 'carol' }, me);
    const againstBot = finishedGame(
      me,
      { id: null, name: 'Pip · Level 1' },
      { botColor: 'black', botLevel: 1 },
    );
    const notHers = finishedGame({ id: bob.id, name: 'bob' }, { id: carol.id, name: 'carol' });
    await repo.insertFinishedGame(againstBob, moveRows(againstBob.id, 2));
    await repo.insertFinishedGame(againstCarol, []);
    await repo.insertFinishedGame(againstBot, moveRows(againstBot.id, 3));
    await repo.insertFinishedGame(notHers, []);
    const bobsRecord = await repo.getStatsOf(bob.id, 'human');

    const res = await deleteAccount(alice);

    expect(res.status).toBe(200);
    // The account, and by cascade its password account and sessions.
    expect(await countWhere('users', 'id', alice.id)).toBe(0);
    expect(await countWhere('accounts', 'user_id', alice.id)).toBe(0);
    expect(await countWhere('sessions', 'user_id', alice.id)).toBe(0);
    // Its game against the computer and that game's moves.
    expect(await gameRow(againstBot.id)).toBeUndefined();
    expect(await countWhere('moves', 'game_id', againstBot.id)).toBe(0);
    // Its games against people: kept as they are, the id cleared (#232); public stays public.
    expect(await gameRow(againstBob.id)).toEqual({
      white_user_id: null,
      white_name: 'alice',
      black_user_id: bob.id,
      black_name: 'bob',
      visibility: 'public',
    });
    expect(await countWhere('moves', 'game_id', againstBob.id)).toBe(2);
    expect(await gameRow(againstCarol.id)).toMatchObject({
      white_user_id: carol.id,
      black_user_id: null,
      black_name: 'alice',
    });
    expect(await gameRow(notHers.id)).toMatchObject({ white_name: 'bob', black_name: 'carol' });
    // The others: unchanged.
    expect(await countWhere('users', 'id', bob.id)).toBe(1);
    expect(await repo.getStatsOf(bob.id, 'human')).toEqual(bobsRecord);
  });

  it('what the opponent sees: past games and the replay keep the name, with no profile', async () => {
    const alice = await signUp('alice');
    const bob = await signUp('bob');
    const game = finishedGame(
      { id: alice.id, name: 'alice' },
      { id: bob.id, name: 'bob' },
      // A real game id: the replay route checks the format.
      { id: 'Rp4yGame', visibility: 'public' },
    );
    await getGamesRepository().insertFinishedGame(game, moveRows(game.id, 2));

    await deleteAccount(alice).expect(200);

    const past = await request(app).get('/me/past-games').set('Cookie', bob.cookie).expect(200);
    expect(past.body.games).toEqual([
      expect.objectContaining({ gameId: game.id, opponent: { name: 'alice' } }),
    ]);
    const replay = await request(app)
      .get(`/public-games/${game.id}`)
      .set('Cookie', bob.cookie)
      .expect(200);
    expect(replay.body.white).toEqual({ name: 'alice', profile: null });
    const profile = await request(app).get('/players/alice').set('Cookie', bob.cookie);
    expect(profile.status).toBe(404);
    expect(profile.body.error.code).toBe('PLAYER_NOT_FOUND');
  });

  it("the user row's delete fails inside better-auth's transaction: its rows stay, its computer games are gone (#232)", async () => {
    const alice = await signUp('alice');
    const bob = await signUp('bob');
    const me = { id: alice.id, name: 'alice' };
    const againstBob = finishedGame(me, { id: bob.id, name: 'bob' });
    const againstBot = finishedGame(
      me,
      { id: null, name: 'Pip · Level 1' },
      { botColor: 'black', botLevel: 1 },
    );
    await getGamesRepository().insertFinishedGame(againstBob, []);
    await getGamesRepository().insertFinishedGame(againstBot, moveRows(againstBot.id, 3));
    // The last statement of better-auth's transaction (after the sessions and accounts) fails.
    await database.query(
      `create function refuse_user_delete() returns trigger language plpgsql as
         $$ begin raise exception 'user delete refused (test)'; end $$`,
    );
    await database.query(
      `create trigger refuse_user_delete before delete on users
         for each row execute function refuse_user_delete()`,
    );
    try {
      const res = await deleteAccount(alice);

      expect(res.status).toBeGreaterThanOrEqual(500);
    } finally {
      await database.query('drop trigger refuse_user_delete on users');
      await database.query('drop function refuse_user_delete()');
    }
    // Rolled back: the sessions and the password account too. The computer game was deleted
    // before (beforeDelete, #232); the game against Bob is untouched.
    expect(await countWhere('users', 'id', alice.id)).toBe(1);
    expect(await countWhere('accounts', 'user_id', alice.id)).toBe(1);
    expect(await countWhere('sessions', 'user_id', alice.id)).toBe(1);
    expect(await gameRow(againstBob.id)).toMatchObject({
      white_user_id: alice.id,
      white_name: 'alice',
    });
    expect(await gameRow(againstBot.id)).toBeUndefined();
    expect(await countWhere('moves', 'game_id', againstBot.id)).toBe(0);
    await request(app).get('/me').set('Cookie', alice.cookie).expect(200);

    // Without the trigger, the next attempt deletes as usual.
    await deleteAccount(alice).expect(200);
    expect(await gameRow(againstBob.id)).toMatchObject({
      white_user_id: null,
      white_name: 'alice',
    });
  });

  it('a player with a game is refused: 409, and every row stays', async () => {
    const alice = await signUp('alice');
    gameManager.createGame({ playerId: alice.id, name: 'alice' }, 'white');

    const res = await deleteAccount(alice);

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('GAME_IN_PROGRESS');
    expect(await countWhere('users', 'id', alice.id)).toBe(1);
    expect(await countWhere('sessions', 'user_id', alice.id)).toBe(1);
  });
});
