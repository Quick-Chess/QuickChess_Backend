/**
 * Users, for the admin dashboard (GitHub issue #133): list them, ban and unban them, end their
 * sessions. The work is better-auth's admin plugin's (src/auth/auth.ts), called on the server with
 * the admin's own request headers; its HTTP routes are switched off, so this API (behind
 * requireAdmin) is the only way in.
 *
 *   ban            users.banned + reason + end date; their sessions are deleted, so their game
 *                  connections close ("Account suspended") and they can't sign in until it ends
 *   unban          the ban is lifted; they can sign in again
 *   end sessions   signed out everywhere ("Session ended"); they can sign in again
 *
 * Users are named by username, never by id (no ids to browsers). An admin can't be banned or
 * signed out here: that includes the admin themself.
 */
import type { IncomingHttpHeaders } from 'node:http';
import { fromNodeHeaders } from 'better-auth/node';
import { ADMIN_ROLE, getAuth } from '../auth/auth.js';
import { ForbiddenError, NotFoundError } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';

const logger = rootLogger.child({ service: 'admin' });

const DAY_SECONDS = 24 * 60 * 60;

/** A user as the dashboard sees it: no id, no password, no session. */
export interface AdminUserView {
  username: string;
  email: string;
  role: string;
  banned: boolean;
  banReason: string | null;
  /** When the ban ends by itself; null = until lifted (or not banned). */
  banExpires: Date | null;
  createdAt: Date;
}

export interface AdminUserList {
  users: AdminUserView[];
  /** How many users match the search, on all pages. */
  total: number;
  page: number;
  pageSize: number;
}

/** A user row as better-auth returns it (the fields this file reads). */
interface StoredUser {
  id: string;
  name: string;
  username?: string | null;
  email: string;
  role?: string | null;
  banned?: boolean | null;
  banReason?: string | null;
  banExpires?: Date | null;
  createdAt: Date;
}

function buildAdminUserView(user: StoredUser): AdminUserView {
  return {
    username: user.username ?? user.name,
    email: user.email,
    role: user.role ?? 'user',
    banned: user.banned === true,
    banReason: user.banned ? (user.banReason ?? null) : null,
    banExpires: user.banned && user.banExpires ? new Date(user.banExpires) : null,
    createdAt: new Date(user.createdAt),
  };
}

/** Newest accounts first; `search` = part of the username. */
export async function listUsers(
  adminHeaders: IncomingHttpHeaders,
  { search, page, pageSize }: { search?: string; page: number; pageSize: number },
): Promise<AdminUserList> {
  const { users, total } = await getAuth().api.listUsers({
    headers: fromNodeHeaders(adminHeaders),
    query: {
      // better-auth's `name` is the username for every account (auth.ts sign-up, the default
      // admin); its search can't use the username field itself.
      ...(search ? { searchValue: search, searchField: 'name', searchOperator: 'contains' } : {}),
      limit: pageSize,
      offset: (page - 1) * pageSize,
      sortBy: 'createdAt',
      sortDirection: 'desc',
    },
  });
  return {
    users: (users as StoredUser[]).map(buildAdminUserView),
    total,
    page,
    pageSize,
  };
}

/** The user an action is about: 404 if there is none, 403 if it's an admin. */
async function findTargetUser(username: string): Promise<StoredUser> {
  const context = await getAuth().$context;
  const user = await context.adapter.findOne<StoredUser>({
    model: 'user',
    where: [{ field: 'username', value: username }],
  });
  if (!user) throw new NotFoundError('No user with this username', { code: 'USER_NOT_FOUND' });
  if (user.role === ADMIN_ROLE) {
    throw new ForbiddenError("Admins can't be banned or signed out here", {
      code: 'TARGET_IS_ADMIN',
    });
  }
  return user;
}

/** Ban a player: `days` missing = until lifted. Ends all their sessions. */
export async function banUser(
  adminHeaders: IncomingHttpHeaders,
  username: string,
  { reason, days }: { reason: string; days?: number },
): Promise<AdminUserView> {
  const target = await findTargetUser(username);
  const { user } = await getAuth().api.banUser({
    headers: fromNodeHeaders(adminHeaders),
    body: {
      userId: target.id,
      banReason: reason,
      ...(days ? { banExpiresIn: days * DAY_SECONDS } : {}),
    },
  });
  logger.info('admin banned a user', { bannedUsername: username, days: days ?? null, reason });
  return buildAdminUserView(user as StoredUser);
}

/** Lift a player's ban. */
export async function unbanUser(
  adminHeaders: IncomingHttpHeaders,
  username: string,
): Promise<AdminUserView> {
  const target = await findTargetUser(username);
  const { user } = await getAuth().api.unbanUser({
    headers: fromNodeHeaders(adminHeaders),
    body: { userId: target.id },
  });
  logger.info('admin unbanned a user', { unbannedUsername: username });
  return buildAdminUserView(user as StoredUser);
}

/** Sign a player out everywhere (their game connections close). */
export async function endUserSessions(
  adminHeaders: IncomingHttpHeaders,
  username: string,
): Promise<void> {
  const target = await findTargetUser(username);
  await getAuth().api.revokeUserSessions({
    headers: fromNodeHeaders(adminHeaders),
    body: { userId: target.id },
  });
  logger.info("admin ended a user's sessions", { targetUsername: username });
}
