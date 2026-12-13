/** Admin accounts: logging in to the dashboard, and checking who is logged in. */
import type { AdminUserRow } from '../db/schema/index.js';
import { checkLoginPassword, hashPassword } from '../lib/auth/password.js';
import { createAdminToken, readAdminToken } from '../lib/auth/tokens.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { getAdminUsersRepository } from '../repositories/admin-users.repository.js';

const logger = rootLogger.child({ service: 'admin' });

/** Returns the token for the admin's cookie. `login` is a username or an email. */
export async function loginAdmin(loginCredentials: {
  login: string;
  password: string;
}): Promise<string> {
  const admin = await checkLoginPassword(
    loginCredentials.password,
    await getAdminUsersRepository().findAdminByLogin(loginCredentials.login),
  );
  logger.info('admin logged in', { adminUsername: admin.username });
  return createAdminToken(admin.id);
}

/**
 * The admin this token belongs to, or undefined if it is not valid. Looked up in the database
 * on every request, so deleting an admin works at once.
 */
export async function findAdmin(token: string): Promise<AdminUserRow | undefined> {
  const adminId = await readAdminToken(token);
  return adminId ? getAdminUsersRepository().findAdminById(adminId) : undefined;
}

export async function createAdmin(admin: {
  username: string;
  email: string;
  password: string;
}): Promise<void> {
  const { username, email, password } = admin;
  const passwordHash = await hashPassword(password);
  await getAdminUsersRepository().createAdmin({ username, email, passwordHash });
}
