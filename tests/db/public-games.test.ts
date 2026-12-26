/**
 * Public games on a real Postgres (PGlite, GitHub issue #202): the migration's column and check,
 * the profile list (both seats, newest first, keyset pages, public only) and the plan it uses.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { postgresGamesRepository as games } from '../../src/repositories/games.repository.js';
import { createAccount, finishedGame, moveRows } from '../support/db-rows.js';
import { useTestDatabase, type TestDatabase } from '../support/test-database.js';

let database: TestDatabase;
let alice: { id: string; name: string };
let bob: { id: string; name: string };

beforeAll(async () => {
  database = await useTestDatabase();
}, 60_000);
beforeEach(async () => {
  await database.empty();
  alice = { id: (await createAccount('alice')).id, name: 'alice' };
  bob = { id: (await createAccount('bob')).id, name: 'bob' };
});
afterAll(async () => {
  await database.close();
});

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 20, 12, minutes));

describe('the visibility column (migration 0013)', () => {
  it('a game saved without one is private (games saved before #202)', async () => {
    const { visibility: _, ...old } = finishedGame(alice, bob);
    await games.insertFinishedGame(old, []);
    expect(await database.query('select visibility from games')).toEqual([
      { visibility: 'private' },
    ]);
  });

  it("only 'public' or 'private': anything else is refused", async () => {
    await expect(
      games.insertFinishedGame(finishedGame(alice, bob, { visibility: 'friends' }), []),
    ).rejects.toThrow();
    expect(await database.query('select id from games')).toEqual([]);
  });
});

describe('findSavedGame: any saved game with its moves', () => {
  it('found by id whoever asks, with its moves in order; undefined if none', async () => {
    const game = finishedGame(alice, bob, { visibility: 'public' });
    await games.insertFinishedGame(game, moveRows(game.id, 3));

    const found = await games.findSavedGame(game.id);

    expect(found?.game).toMatchObject({ id: game.id, visibility: 'public' });
    expect(found?.moves.map((m) => m.san)).toEqual(['m1', 'm2', 'm3']);
    expect(await games.findSavedGame('nothere1')).toBeUndefined();
  });
});

describe('listPublicGamesOf: a profile’s public games', () => {
  it('both seats, public only, newest first; never another player’s', async () => {
    const carol = { id: (await createAccount('carol')).id, name: 'carol' };
    const asWhite = finishedGame(alice, bob, { visibility: 'public', endedAt: at(1) });
    const asBlack = finishedGame(bob, alice, { visibility: 'public', endedAt: at(3) });
    const hidden = finishedGame(alice, bob, { visibility: 'private', endedAt: at(5) });
    const others = finishedGame(bob, carol, { visibility: 'public', endedAt: at(4) });
    const vsBot = finishedGame(
      alice,
      { id: null, name: 'Juno' },
      {
        visibility: 'public',
        botColor: 'black',
        endedAt: at(2),
      },
    );
    for (const g of [asWhite, asBlack, hidden, others, vsBot])
      await games.insertFinishedGame(g, []);

    const rows = await games.listPublicGamesOf(alice.id, { limit: 10 });

    expect(rows.map((r) => r.id)).toEqual([asBlack.id, vsBot.id, asWhite.id]);
  });

  it('keyset pages: after the last game of a page, ties broken by id, nothing twice', async () => {
    const all = [0, 1, 1, 1, 2].map((minute) =>
      finishedGame(alice, bob, { visibility: 'public', endedAt: at(minute) }),
    );
    for (const g of all) await games.insertFinishedGame(g, []);

    const seen: string[] = [];
    let after: { endedAt: Date; id: string } | undefined;
    // Bounded: a broken keyset would hand back the same page for ever.
    for (let pages = 0; pages < 10; pages++) {
      const page = await games.listPublicGamesOf(alice.id, { limit: 2, ...(after && { after }) });
      if (page.length === 0) break;
      seen.push(...page.map((r) => r.id));
      const last = page.at(-1)!;
      after = { endedAt: last.endedAt, id: last.id };
    }

    expect(seen).toHaveLength(5);
    expect(new Set(seen).size).toBe(5);
    const expected = [...all]
      .sort((a, b) => b.endedAt.getTime() - a.endedAt.getTime() || (a.id < b.id ? 1 : -1))
      .map((g) => g.id);
    expect(seen).toEqual(expected);
  });

  it('the plan: the partial index, keyset included (seeded table)', async () => {
    const players = [alice, bob];
    for (let i = 0; i < 18; i++) {
      players.push({ id: (await createAccount(`p${i}`)).id, name: `p${i}` });
    }
    // 2,000 games, a tenth public, spread over 20 players.
    await database.query(`
      insert into games (id, white_user_id, white_name, black_user_id, black_name, winner, end_reason,
        initial_ms, increment_ms, white_ms_left, black_ms_left, final_fen, move_count, visibility,
        created_at, started_at, ended_at)
      select 's' || lpad(n::text, 7, '0'), w.id, 'w', b.id, 'b', 'white', 'checkmate',
        600000, 0, 1, 1, 'x', 1, case when n % 10 = 0 then 'public' else 'private' end,
        now(), now(), now() - (n || ' minutes')::interval
      from generate_series(1, 2000) as n
      join lateral (select id from users order by id offset (n % 20) limit 1) w on true
      join lateral (select id from users order by id offset ((n + 7) % 20) limit 1) b on true`);
    await database.query('analyze games');

    const plan = await database.query<{ 'QUERY PLAN': string }>(
      `explain select * from games where white_user_id = $1 and visibility = 'public'
         and (ended_at, id) < (now(), 'zzzzzzzz') order by ended_at desc, id desc limit 21`,
      [alice.id],
    );
    const text = plan.map((row) => row['QUERY PLAN']).join('\n');

    // The partial index, with the keyset in its condition. (With a few rows per player Postgres
    // may add a small sort after a bitmap scan; with many it walks the index in order.)
    expect(text).toContain('games_white_public_ended_idx');
    expect(text).toMatch(/Index Cond: .*ROW\(ended_at, id\) </);
  }, 60_000);
});
