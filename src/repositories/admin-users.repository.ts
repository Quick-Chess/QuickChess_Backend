/**
 * Admin accounts: the `admin_users` table (src/db/schema/admin-users.ts).
 *
 * Like the other repositories: Postgres here, replaced by an in-memory version in tests; the app
 * calls it through getAdminUsersRepository().
 */
import { eq, or } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { adminUsers, type AdminUserRow, type NewAdminUserRow } from '../db/schema/index.js';

/** Where admin accounts are stored. */
export interface AdminUsersRepository {
  findAdminById(id: string): Promise<AdminUserRow | undefined>;
  /** `login` is a username or an email. (A username can't look like an email.) */
  findAdminByLogin(login: string): Promise<AdminUserRow | undefined>;
  createAdmin(admin: NewAdminUserRow): Promise<void>;
}

/** The real implementation (exported for its own tests, tests/db/). */
export const postgresAdminUsersRepository: AdminUsersRepository = {
  async findAdminById(id) {
    const [admin] = await getDb().select().from(adminUsers).where(eq(adminUsers.id, id));
    return admin;
  },

  async findAdminByLogin(login) {
    const [admin] = await getDb()
      .select()
      .from(adminUsers)
      .where(or(eq(adminUsers.username, login), eq(adminUsers.email, login)));
    return admin;
  },

  async createAdmin(admin) {
    await getDb().insert(adminUsers).values(admin);
  },
};

let repository: AdminUsersRepository = postgresAdminUsersRepository;

/** Replace where admin accounts are stored (tests use an in-memory one). */
export function setAdminUsersRepository(replacement: AdminUsersRepository): void {
  repository = replacement;
}

/** The active repository: `getAdminUsersRepository().findAdminById(id)`. */
export const getAdminUsersRepository = (): AdminUsersRepository => repository;
