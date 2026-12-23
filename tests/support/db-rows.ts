/** Rows for the repositories' database tests (#119): accounts and finished games. */
import { getDb } from '../../src/db/client.js';
import { users, type NewGameRow, type NewMoveRow } from '../../src/db/schema/index.js';

/** A `users` row (better-auth creates them in the app; the tests only need the row). */
export async function createAccount(name: string) {
  const [user] = await getDb()
    .insert(users)
    .values({ username: name, email: `${name}@example.com`, name })
    .returning();
  return user!;
}

let next = 0;
/** A unique 8-character game id. */
export const gameId = () => `g${String(++next).padStart(7, '0')}`;

/** A finished game, white against black; override any field. */
export function finishedGame(
  white: { id: string | null; name: string },
  black: { id: string | null; name: string },
  overrides: Partial<NewGameRow> = {},
): NewGameRow {
  const endedAt = overrides.endedAt ?? new Date('2026-12-20T12:00:00Z');
  return {
    id: gameId(),
    whiteUserId: white.id,
    whiteName: white.name,
    blackUserId: black.id,
    blackName: black.name,
    winner: 'white',
    endReason: 'checkmate',
    initialMs: 600_000,
    incrementMs: 0,
    whiteMsLeft: 590_000,
    blackMsLeft: 580_000,
    finalFen: '8/8/8/8/8/8/8/8 w - - 0 1',
    moveCount: 2,
    rematchOf: null,
    createdAt: new Date(endedAt.getTime() - 10 * 60_000),
    startedAt: new Date(endedAt.getTime() - 9 * 60_000),
    endedAt,
    ...overrides,
  };
}

/** `count` moves for a game, alternating colours. */
export function moveRows(game: string, count: number): NewMoveRow[] {
  return Array.from({ length: count }, (_, i) => ({
    gameId: game,
    ply: i + 1,
    color: i % 2 === 0 ? ('white' as const) : ('black' as const),
    fromSquare: 'e2',
    toSquare: 'e4',
    promotion: null,
    san: `m${i + 1}`,
    clockMsLeft: 600_000 - i * 1000,
  }));
}
