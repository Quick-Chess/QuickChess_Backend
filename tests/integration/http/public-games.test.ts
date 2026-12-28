/**
 * Public games and player profiles (GitHub issue #202) over HTTP: GET /public-games/:id,
 * GET /players/:username and GET /players/:username/public-games. Saved games are kept in memory
 * (tests/support/); the Postgres queries have their own tests (tests/db/public-games.test.ts).
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { createApp } from '../../../src/app.js';
import type { NewGameRow } from '../../../src/db/schema/index.js';
import type { Player } from '../../../src/game/types.js';
import { waitForGameSaves } from '../../../src/services/game-manager.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { finishedGame as gameRow, moveRows } from '../../support/db-rows.js';
import {
  clearSavedGames,
  clearUsers,
  memoryGamesRepository,
  savedGames,
} from '../../support/memory-repositories.js';
import { createTestPlayer } from '../../support/players.js';
import { request } from '../../support/request.js';
import { storedUsers } from '../../support/test-auth.js';

const app = createApp();

beforeEach(() => {
  gameManager.clear();
  clearUsers();
  clearSavedGames();
});

interface Account {
  player: Player;
  cookie: string;
  /** For gameRow(): the stored id and the name played under. */
  seat: { id: string; name: string };
}

async function newAccount(username: string): Promise<Account> {
  const { playerId, name, cookie } = await createTestPlayer(username);
  return { player: { playerId, name }, cookie, seat: { id: playerId, name } };
}

const get = (path: string, cookie: string) => request(app).get(path).set('Cookie', cookie);

/** Play a game through the games service (white e4, black resigns) and wait for its save. */
async function played(white: Player, black: Player, visibility: 'public' | 'private') {
  const { gameId } = gameManager.createGame(white, 'white', visibility);
  gameManager.joinAsPlayer(gameId, black);
  gameManager.makeMove(gameId, white.playerId, { from: 'e2', to: 'e4' });
  gameManager.resign(gameId, black.playerId);
  await waitForGameSaves();
  return gameId;
}

/** Game ids from the game id alphabet (db-rows' ids are for the database tests). */
const ALPHABET = 'abcdefghijkmnopqrstuvwxyz';
let saved = 0;
const nextId = () => {
  const n = saved++;
  return `Pub${ALPHABET[Math.floor(n / ALPHABET.length) % ALPHABET.length]}${ALPHABET[n % ALPHABET.length]}234`;
};

/** Save a game row directly (exact end times, bot seats), under a valid game id. */
async function save(row: NewGameRow, moves = 0) {
  const id = nextId();
  await memoryGamesRepository.insertFinishedGame({ ...row, id }, moveRows(id, moves));
  return id;
}

const ban = (username: string, banExpires: Date | null = null) => {
  const user = storedUsers().find((u) => u.username === username)!;
  user.banned = true;
  user.banExpires = banExpires;
};

describe('saving: the live game’s visibility goes with it', () => {
  it('a public game is saved public; a private one, private', async () => {
    const [alice, bob] = [await newAccount('alice'), await newAccount('bob')];
    const pub = await played(alice.player, bob.player, 'public');
    const priv = await played(alice.player, bob.player, 'private');

    const visibilityOf = (id: string) =>
      savedGames().find((s) => s.game.id === id)?.game.visibility;
    expect(visibilityOf(pub)).toBe('public');
    expect(visibilityOf(priv)).toBe('private');
  });
});

describe('your Past games show each game’s visibility (#210)', () => {
  it('the list and the replay: public, private, and an older game (no visibility saved) private', async () => {
    const [alice, bob] = [await newAccount('alice'), await newAccount('bob')];
    const pub = await played(alice.player, bob.player, 'public');
    const priv = await played(alice.player, bob.player, 'private');
    const old = await save(gameRow(alice.seat, bob.seat, { endedAt: new Date(0) }));

    const list = await get('/me/past-games', alice.cookie).expect(200);
    const byId = Object.fromEntries(
      (list.body.games as { gameId: string; visibility: string }[]).map((g) => [
        g.gameId,
        g.visibility,
      ]),
    );
    expect(byId).toEqual({ [pub]: 'public', [priv]: 'private', [old]: 'private' });

    for (const [id, visibility] of [
      [pub, 'public'],
      [priv, 'private'],
      [old, 'private'],
    ]) {
      const game = await get(`/me/past-games/${id}`, bob.cookie).expect(200);
      expect(game.body.visibility).toBe(visibility);
    }
  });
});

describe('GET /public-games/:id', () => {
  it('a public game → 200 for anyone signed in: players with profile links, moves, no ids', async () => {
    const [alice, bob, carol] = [
      await newAccount('alice'),
      await newAccount('bob'),
      await newAccount('carol'),
    ];
    const gameId = await played(alice.player, bob.player, 'public');

    const res = await get(`/public-games/${gameId}`, carol.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      gameId,
      visibility: 'public',
      white: { name: 'alice', profile: 'alice' },
      black: { name: 'bob', profile: 'bob' },
      result: { winner: 'white', reason: 'resignation' },
      movesPlayed: 1,
      moves: [{ color: 'white', from: 'e2', to: 'e4', san: 'e4' }],
      bot: null,
      assisted: false,
      youPlayed: false,
    });
    const text = JSON.stringify(res.body);
    for (const secret of [alice.player.playerId, bob.player.playerId, '@example.com']) {
      expect(text).not.toContain(secret);
    }
  });

  it('one of its players → youPlayed: true, for a private game too (the app opens Past games)', async () => {
    const [alice, bob] = [await newAccount('alice'), await newAccount('bob')];
    const pub = await played(alice.player, bob.player, 'public');
    const priv = await played(alice.player, bob.player, 'private');

    expect((await get(`/public-games/${pub}`, bob.cookie)).body.youPlayed).toBe(true);
    const own = await get(`/public-games/${priv}`, alice.cookie);
    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({ visibility: 'private', youPlayed: true });
  });

  it('a private game to anyone else, an unknown id → 404 GAME_NOT_FOUND; a malformed id → 400', async () => {
    const [alice, bob, carol] = [
      await newAccount('alice'),
      await newAccount('bob'),
      await newAccount('carol'),
    ];
    const priv = await played(alice.player, bob.player, 'private');

    for (const id of [priv, 'ABCDEFGH']) {
      const res = await get(`/public-games/${id}`, carol.cookie);
      expect(res.status).toBe(404);
      expect(res.body.error).toMatchObject({ code: 'GAME_NOT_FOUND', message: 'Game not found' });
    }
    expect((await get('/public-games/bad', carol.cookie)).status).toBe(400);
  });

  it('a bot game: the bot is no profile; assisted is shown', async () => {
    const [alice, carol] = [await newAccount('alice'), await newAccount('carol')];
    const gameId = await save(
      gameRow(
        alice.seat,
        { id: null, name: 'Juno' },
        {
          visibility: 'public',
          botColor: 'black',
          botLevel: 2,
          botCharacterId: 'juno',
          assisted: true,
          takebackCount: 1,
        },
      ),
      2,
    );

    const res = await get(`/public-games/${gameId}`, carol.cookie);

    expect(res.body).toMatchObject({
      white: { name: 'alice', profile: 'alice' },
      black: { name: 'Juno', profile: null },
      bot: { color: 'black', name: 'Juno', level: 2, characterId: 'juno' },
      assisted: true,
      takebacks: 1,
    });
  });

  it('a banned player’s game stays replayable, without a link to them; an account gone, too', async () => {
    const [alice, bob, carol] = [
      await newAccount('alice'),
      await newAccount('bob'),
      await newAccount('carol'),
    ];
    // dave's account was deleted: the database cleared its id, the side keeps the username (#232).
    const gameId = await save(
      gameRow(alice.seat, { id: null, name: 'dave' }, { visibility: 'public' }),
    );
    const withBob = await played(alice.player, bob.player, 'public');
    ban('bob');

    expect((await get(`/public-games/${gameId}`, carol.cookie)).body.black).toEqual({
      name: 'dave',
      profile: null,
    });
    const res = await get(`/public-games/${withBob}`, carol.cookie);
    expect(res.status).toBe(200);
    expect(res.body.black).toEqual({ name: 'bob', profile: null });
  });
});

describe('GET /players/:username', () => {
  it('joined date and the record, as /me/stats counts it, private games included', async () => {
    const [alice, bob, carol] = [
      await newAccount('alice'),
      await newAccount('bob'),
      await newAccount('carol'),
    ];
    await played(alice.player, bob.player, 'public'); // alice wins
    await played(bob.player, alice.player, 'private'); // bob wins
    await save(
      gameRow(alice.seat, { id: null, name: 'Juno' }, { visibility: 'private', botColor: 'black' }),
    );

    const res = await get('/players/alice', carol.cookie);
    const mine = await get('/me/stats', alice.cookie);
    const mineBot = await get('/me/stats?opponent=bot', alice.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      username: 'alice',
      joinedAt: expect.any(String),
      stats: { human: mine.body, bot: mineBot.body },
    });
    expect(res.body.stats.human).toEqual({ played: 2, wins: 1, losses: 1, draws: 0 });
    expect(res.body.stats.bot).toEqual({ played: 1, wins: 1, losses: 0, draws: 0 });
  });

  it('any case finds the player', async () => {
    const [, carol] = [await newAccount('alice'), await newAccount('carol')];
    const res = await get('/players/ALiCe', carol.cookie);
    expect(res.status).toBe(200);
    expect(res.body.username).toBe('alice');
  });

  it('unknown, or banned (until lifted or not yet over) → 404 PLAYER_NOT_FOUND; a ban that ended → 200', async () => {
    const [, , carol] = [
      await newAccount('alice'),
      await newAccount('bob'),
      await newAccount('carol'),
    ];
    ban('alice');
    ban('bob', new Date(Date.now() + 60_000));

    for (const name of ['nobody', 'alice', 'bob']) {
      const res = await get(`/players/${name}`, carol.cookie);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('PLAYER_NOT_FOUND');
    }
    ban('bob', new Date(Date.now() - 60_000));
    expect((await get('/players/bob', carol.cookie)).status).toBe(200);
  });

  it('a malformed username → 400 VALIDATION_ERROR', async () => {
    const carol = await newAccount('carol');
    expect((await get('/players/ab', carol.cookie)).status).toBe(400);
    expect((await get('/players/a%20b%20c', carol.cookie)).status).toBe(400);
  });
});

describe('GET /players/:username/public-games', () => {
  /** alice: `count` public games against bob, one a minute apart, and one private game. */
  async function seed(count: number) {
    const [alice, bob, carol] = [
      await newAccount('alice'),
      await newAccount('bob'),
      await newAccount('carol'),
    ];
    const start = Date.parse('2026-12-20T12:00:00Z');
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      // Every other game as Black, so both seats are listed.
      const [white, black] = i % 2 === 0 ? [alice.seat, bob.seat] : [bob.seat, alice.seat];
      ids.push(
        await save(
          gameRow(white, black, { visibility: 'public', endedAt: new Date(start + i * 60_000) }),
        ),
      );
    }
    await save(
      gameRow(alice.seat, bob.seat, {
        visibility: 'private',
        endedAt: new Date(start + 99 * 60_000),
      }),
    );
    return { alice, bob, carol, newestFirst: ids.reverse() };
  }

  it('public games only, newest first, from the player’s side', async () => {
    const { carol, newestFirst } = await seed(3);

    const res = await get('/players/alice/public-games', carol.cookie);

    expect(res.status).toBe(200);
    expect(res.body.games.map((g: { gameId: string }) => g.gameId)).toEqual(newestFirst);
    expect(res.body.nextCursor).toBeNull();
    expect(res.body.games[0]).toEqual({
      gameId: newestFirst[0],
      color: 'white',
      opponent: { name: 'bob', profile: 'bob' },
      bot: null,
      result: { winner: 'white', reason: 'checkmate' },
      outcome: 'win',
      timeControl: { initialMs: 600_000, incrementMs: 0 },
      movesPlayed: 2,
      assisted: false,
      endedAt: expect.any(String),
    });
    expect(res.body.games[1]).toMatchObject({ color: 'black', outcome: 'loss' });
  });

  it('the cursor pages through every game once, with no repeats or gaps; the same game on both profiles', async () => {
    const { carol, newestFirst } = await seed(7);

    const seen: string[] = [];
    let cursor: string | null = '';
    for (let pages = 0; cursor !== null; pages++) {
      expect(pages).toBeLessThan(5);
      const query: string = cursor ? `?limit=3&cursor=${cursor}` : '?limit=3';
      const res = await get(`/players/alice/public-games${query}`, carol.cookie);
      expect(res.status).toBe(200);
      seen.push(...res.body.games.map((g: { gameId: string }) => g.gameId));
      cursor = res.body.nextCursor;
    }
    expect(seen).toEqual(newestFirst);
    const bobs = await get('/players/bob/public-games?limit=50', carol.cookie);
    expect(bobs.body.games.map((g: { gameId: string }) => g.gameId)).toEqual(newestFirst);
  });

  it('games that ended at the same moment page by id, without loss', async () => {
    const [alice, bob, carol] = [
      await newAccount('alice'),
      await newAccount('bob'),
      await newAccount('carol'),
    ];
    const endedAt = new Date('2026-12-20T12:00:00Z');
    for (let i = 0; i < 4; i++)
      await save(gameRow(alice.seat, bob.seat, { visibility: 'public', endedAt }));

    const first = await get('/players/alice/public-games?limit=2', carol.cookie);
    const second = await get(
      `/players/alice/public-games?limit=2&cursor=${first.body.nextCursor}`,
      carol.cookie,
    );

    const ids = [...first.body.games, ...second.body.games].map(
      (g: { gameId: string }) => g.gameId,
    );
    expect(new Set(ids).size).toBe(4);
    expect(second.body.nextCursor).toBeNull();
  });

  it('only private games → an empty list', async () => {
    const [alice, bob, carol] = [
      await newAccount('alice'),
      await newAccount('bob'),
      await newAccount('carol'),
    ];
    await played(alice.player, bob.player, 'private');

    const res = await get('/players/alice/public-games', carol.cookie);
    expect(res.body).toEqual({ games: [], nextCursor: null });
  });

  it('a bad limit or cursor → 400; a banned or unknown player → 404', async () => {
    const { carol } = await seed(1);
    for (const query of [
      '?limit=0',
      '?limit=51',
      '?limit=x',
      '?cursor=nonsense',
      '?cursor=' + 'a'.repeat(300),
    ]) {
      const res = await get(`/players/alice/public-games${query}`, carol.cookie);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    ban('alice');
    expect((await get('/players/alice/public-games', carol.cookie)).status).toBe(404);
    expect((await get('/players/nobody/public-games', carol.cookie)).status).toBe(404);
  });
});

describe('the rate limit: 60 a minute per player, over all three routes', () => {
  it('the 61st request → 429 RATE_LIMITED with Retry-After; another player is not counted', async () => {
    const [alice, carol, dave] = [
      await newAccount('alice'),
      await newAccount('carol'),
      await newAccount('dave'),
    ];
    for (let i = 0; i < 30; i++) {
      expect((await get('/players/alice', carol.cookie)).status).toBe(200);
      expect((await get('/public-games/ABCDEFGH', carol.cookie)).status).toBe(404);
    }

    const refused = await get('/players/alice/public-games', carol.cookie);

    expect(refused.status).toBe(429);
    expect(refused.body.error.code).toBe('RATE_LIMITED');
    expect(refused.headers['retry-after']).toBeDefined();
    expect((await get('/players/alice', dave.cookie)).status).toBe(200);
    void alice;
  });
});
