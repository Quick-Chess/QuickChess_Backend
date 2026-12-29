/**
 * Load-test accounts and moves (GitHub issue #257): load-tests/lib/accounts.ts and moves.ts.
 * The moves are checked with chess.js, as the k6 scripts use it: every move chosen is legal,
 * whole games included, and a seed repeats a game.
 */
import { describe, expect, it } from '@jest/globals';
import { Chess } from 'chess.js';
import {
  accountEmail,
  accountName,
  accountsNeeded,
  accountsOfUser,
  DEFAULT_PREFIX,
} from '../../../load-tests/lib/accounts.js';
import { newMoves, pickMove, seededRandom, thinkMs } from '../../../load-tests/lib/moves.js';
import { isReservedUsername } from '../../../src/validators/auth.validators.js';

describe('accounts', () => {
  it('names them with the prefix and three digits', () => {
    expect(accountName(DEFAULT_PREFIX, 1)).toBe('loadtest-001');
    expect(accountName(DEFAULT_PREFIX, 42)).toBe('loadtest-042');
    expect(accountName('lt-', 1234)).toBe('lt-1234');
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses account number %s', (index) => {
    expect(() => accountName(DEFAULT_PREFIX, index)).toThrow('Bad account number');
  });

  it('uses usernames that sign-up accepts (not reserved, 3–30 characters)', () => {
    for (const index of [1, 999]) {
      const name = accountName(DEFAULT_PREFIX, index);
      expect(isReservedUsername(name)).toBe(false);
      expect(name.length).toBeGreaterThanOrEqual(3);
      expect(name.length).toBeLessThanOrEqual(30);
    }
  });

  it('gives each virtual user two accounts of its own', () => {
    expect(accountsOfUser(1)).toEqual([1, 2]);
    expect(accountsOfUser(2)).toEqual([3, 4]);
    const used = new Set<number>();
    for (let vu = 1; vu <= 100; vu++) {
      for (const account of accountsOfUser(vu)) {
        expect(used.has(account)).toBe(false);
        used.add(account);
      }
    }
    expect(Math.max(...used)).toBe(accountsNeeded(100));
  });

  it.each([0, -2, 2.5])('refuses virtual user %s', (vu) => {
    expect(() => accountsOfUser(vu)).toThrow('Bad virtual user');
  });

  it('gives an email on the domain', () => {
    expect(accountEmail('loadtest-001', 'example.com')).toBe('loadtest-001@example.com');
  });
});

describe('seededRandom', () => {
  it('repeats the same numbers for the same seed', () => {
    const a = seededRandom(42);
    const b = seededRandom(42);
    const first = Array.from({ length: 20 }, () => a());
    expect(Array.from({ length: 20 }, () => b())).toEqual(first);
  });

  it('gives other numbers for another seed', () => {
    const a = seededRandom(1);
    const b = seededRandom(2);
    expect(Array.from({ length: 5 }, () => a())).not.toEqual(Array.from({ length: 5 }, () => b()));
  });

  it('stays in [0, 1) and spreads over it', () => {
    const random = seededRandom(7);
    const buckets = new Array<number>(10).fill(0);
    for (let i = 0; i < 10_000; i++) {
      const value = random();
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
      buckets[Math.floor(value * 10)]!++;
    }
    for (const count of buckets) expect(count).toBeGreaterThan(800);
  });
});

describe('pickMove', () => {
  const legal = [
    { from: 'e2', to: 'e4' },
    { from: 'd2', to: 'd4' },
    { from: 'g1', to: 'f3' },
  ];

  it('is undefined when there is no legal move', () => {
    expect(pickMove([], () => 0.5)).toBeUndefined();
  });

  it('chooses by the random number, the last one included', () => {
    expect(pickMove(legal, () => 0)).toEqual({ from: 'e2', to: 'e4' });
    expect(pickMove(legal, () => 0.5)).toEqual({ from: 'd2', to: 'd4' });
    expect(pickMove(legal, () => 0.9999)).toEqual({ from: 'g1', to: 'f3' });
  });

  it('never goes past the end, even with a random number of 1', () => {
    expect(pickMove(legal, () => 1)).toEqual({ from: 'g1', to: 'f3' });
  });

  it('keeps the promotion piece and drops the other fields chess.js adds', () => {
    expect(
      pickMove([{ from: 'a7', to: 'a8', promotion: 'q', san: 'a8=Q' } as never], () => 0),
    ).toEqual({
      from: 'a7',
      to: 'a8',
      promotion: 'q',
    });
  });

  it('plays whole games of legal moves only, as the k6 scripts do', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const random = seededRandom(seed);
      const chess = new Chess();
      for (let ply = 0; ply < 300 && !chess.isGameOver(); ply++) {
        const move = pickMove(chess.moves({ verbose: true }), random)!;
        expect(() => chess.move(move)).not.toThrow();
      }
    }
  });

  it('repeats a game for the same seed', () => {
    const play = (seed: number) => {
      const random = seededRandom(seed);
      const chess = new Chess();
      for (let ply = 0; ply < 40 && !chess.isGameOver(); ply++) {
        chess.move(pickMove(chess.moves({ verbose: true }), random)!);
      }
      return chess.history();
    };
    expect(play(99)).toEqual(play(99));
  });
});

describe('thinkMs', () => {
  it('is between the two, both included', () => {
    expect(thinkMs(2000, 10_000, () => 0)).toBe(2000);
    expect(thinkMs(2000, 10_000, () => 0.999999)).toBe(10_000);
    expect(thinkMs(500, 500, () => 0.7)).toBe(500);
  });

  it('refuses a maximum below the minimum', () => {
    expect(() => thinkMs(10, 5, () => 0)).toThrow('the maximum is lower');
  });
});

describe('newMoves', () => {
  const played = [
    { from: 'e2', to: 'e4' },
    { from: 'e7', to: 'e5' },
    { from: 'g1', to: 'f3' },
  ];

  it('gives the moves the local board has not seen', () => {
    expect(newMoves(played, 1)).toEqual(played.slice(1));
    expect(newMoves(played, 0)).toEqual(played);
  });

  it('is empty when the board is up to date', () => {
    expect(newMoves(played, 3)).toEqual([]);
  });

  it('refuses a board ahead of the server (a takeback, which the load test never asks for)', () => {
    expect(() => newMoves(played, 4)).toThrow('the local board 4');
  });
});
