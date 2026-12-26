/**
 * Public games and player profiles (GitHub issue #202, epic #203): what anyone signed in may see
 * of a finished game and of a player.
 *
 *   getPublicGame(viewer, id)       a public game's replay, or any game the viewer played
 *                                   (\`youPlayed\`: the app opens their own Past games page, which
 *                                   has analysis). Everything else: 404 GAME_NOT_FOUND, so a
 *                                   saved private game reveals nothing (#202's decision).
 *   getPlayerProfile(username)      joined date and the record (private games as counts only)
 *   listPublicGamesOf(username, …)  the player's public games, newest first, keyset pages
 *
 * A profile exists for an account that exists and isn't banned: otherwise 404 PLAYER_NOT_FOUND
 * (abusers aren't showcased; a deleted account is unknown). In a replay or a list, a player's
 * name links to a profile only if it exists (\`profile\`), from the stored user id, never the
 * display name. No route here returns user ids, emails or session data, and none offers analysis.
 */
import { getAuth } from '../auth/auth.js';
import type { GameRow } from '../db/schema/index.js';
import type {
  Color,
  PlayerProfile,
  PromotionPiece,
  PublicGame,
  PublicGameSummary,
  PublicGamesPage,
  PublicPlayerView,
} from '../game/types.js';
import { NotFoundError } from '../lib/errors/index.js';
import { logger } from '../lib/logger/index.js';
import { getGamesRepository, type GameKey } from '../repositories/games.repository.js';
import { getBotViewOf, getOutcomeFor } from './game-records.service.js';

const publicLogger = logger.child({ service: 'public-games' });

/** Profile list pages: at most this many games, 20 unless asked. */
export const PUBLIC_GAMES_MAX_LIMIT = 50;
export const PUBLIC_GAMES_DEFAULT_LIMIT = 20;

/** The stored account fields read here (better-auth's user model, src/db/schema/users.ts). */
interface StoredAccount {
  id: string;
  username: string;
  createdAt: Date | string;
  banned?: boolean | null;
  banExpires?: Date | string | null;
}

/** Banned now: a ban with no end, or one that hasn't ended yet. */
function isBanned(account: StoredAccount, now = Date.now()): boolean {
  if (account.banned !== true) return false;
  return !account.banExpires || new Date(account.banExpires).getTime() > now;
}

async function findAccount(field: 'id' | 'username', value: string) {
  const context = await getAuth().$context;
  return context.adapter.findOne<StoredAccount>({ model: 'user', where: [{ field, value }] });
}

/** The account behind a profile: 404 PLAYER_NOT_FOUND if unknown or banned. */
async function findProfileAccount(username: string): Promise<StoredAccount> {
  // Usernames are stored lowercase (users.ts), so any case finds the account.
  const account = await findAccount('username', username.trim().toLowerCase());
  if (!account || isBanned(account)) {
    throw new NotFoundError('No player with this username', { code: 'PLAYER_NOT_FOUND' });
  }
  return account;
}

/** The username to link to for this account id: none for the bot, a missing or banned account. */
async function profileOf(userId: string | null): Promise<string | null> {
  if (!userId) return null;
  const account = await findAccount('id', userId);
  return account && !isBanned(account) ? account.username : null;
}

/** A saved game for anyone signed in: public, or one they played. */
export async function getPublicGame(viewerId: string, gameId: string): Promise<PublicGame> {
  const found = await getGamesRepository().findSavedGame(gameId);
  const youPlayed =
    found !== undefined &&
    (found.game.whiteUserId === viewerId || found.game.blackUserId === viewerId);
  if (!found || (found.game.visibility !== 'public' && !youPlayed)) {
    throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });
  }
  const { game: row, moves } = found;
  const [whiteProfile, blackProfile] = await Promise.all([
    profileOf(row.whiteUserId),
    profileOf(row.blackUserId),
  ]);
  publicLogger.info('public game opened', { gameId, youPlayed });
  return {
    gameId: row.id,
    visibility: row.visibility === 'public' ? 'public' : 'private',
    white: { name: row.whiteName, profile: whiteProfile },
    black: { name: row.blackName, profile: blackProfile },
    result: { winner: row.winner, reason: row.endReason },
    timeControl: { initialMs: row.initialMs, incrementMs: row.incrementMs },
    finalClock: { whiteMs: row.whiteMsLeft, blackMs: row.blackMsLeft },
    finalFen: row.finalFen,
    movesPlayed: row.moveCount,
    moves: moves.map((m) => ({
      color: m.color,
      from: m.fromSquare,
      to: m.toSquare,
      ...(m.promotion && { promotion: m.promotion as PromotionPiece }),
      san: m.san,
      clockMsLeft: m.clockMsLeft,
    })),
    bot: getBotViewOf(row),
    assisted: row.assisted,
    takebacks: row.takebackCount,
    hintsUsed: row.hintsUsed,
    youPlayed,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
  };
}

/** A player's profile: joined date and the record. */
export async function getPlayerProfile(username: string): Promise<PlayerProfile> {
  const account = await findProfileAccount(username);
  const repo = getGamesRepository();
  const [human, bot] = await Promise.all([
    repo.getStatsOf(account.id, 'human'),
    repo.getStatsOf(account.id, 'bot'),
  ]);
  return {
    username: account.username,
    joinedAt: new Date(account.createdAt),
    stats: { human, bot },
  };
}

/** A page of the player's public games, newest first; `cursor` from the page before. */
export async function listPublicGamesOf(
  username: string,
  { limit, cursor }: { limit: number; cursor?: GameKey },
): Promise<PublicGamesPage> {
  const account = await findProfileAccount(username);
  // One more than asked: if it comes, there is a next page.
  const rows = await getGamesRepository().listPublicGamesOf(account.id, {
    limit: limit + 1,
    ...(cursor && { after: cursor }),
  });
  const page = rows.slice(0, limit);
  const opponents = await Promise.all(
    page.map((row) =>
      profileOf(colorOf(row, account.id) === 'white' ? row.blackUserId : row.whiteUserId),
    ),
  );
  const last = page.at(-1);
  return {
    games: page.map((row, i) => buildSummary(row, account.id, opponents[i] ?? null)),
    nextCursor: rows.length > limit && last ? encodeCursor(last) : null,
  };
}

const colorOf = (row: GameRow, userId: string): Color =>
  row.whiteUserId === userId ? 'white' : 'black';

function buildSummary(
  row: GameRow,
  userId: string,
  opponentProfile: string | null,
): PublicGameSummary {
  const color = colorOf(row, userId);
  const opponent: PublicPlayerView = {
    name: color === 'white' ? row.blackName : row.whiteName,
    profile: opponentProfile,
  };
  return {
    gameId: row.id,
    color,
    opponent,
    bot: getBotViewOf(row),
    result: { winner: row.winner, reason: row.endReason },
    outcome: getOutcomeFor(row, color),
    timeControl: { initialMs: row.initialMs, incrementMs: row.incrementMs },
    movesPlayed: row.moveCount,
    assisted: row.assisted,
    endedAt: row.endedAt,
  };
}

/** The keyset of the page's last game, as an opaque string: base64url of "<endedAt ISO>|<id>". */
export function encodeCursor({ endedAt, id }: GameKey): string {
  return Buffer.from(`${endedAt.toISOString()}|${id}`).toString('base64url');
}

/** The keyset back from a cursor; undefined if it isn't one of ours. */
export function decodeCursor(cursor: string): GameKey | undefined {
  const [time, id, ...rest] = Buffer.from(cursor, 'base64url').toString('utf8').split('|');
  if (!time || !id || rest.length > 0) return undefined;
  const endedAt = new Date(time);
  if (Number.isNaN(endedAt.getTime()) || endedAt.toISOString() !== time) return undefined;
  return { endedAt, id };
}
