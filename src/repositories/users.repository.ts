/**
 * User accounts: the `users` table (src/db/schema/users.ts).
 *
 * The rest of the app calls it through getUsersRepository(). It runs against Postgres; tests
 * replace it with an in-memory one (setUsersRepository, see tests/support/memory-repositories.ts),
 * so they run without a database.
 */
import { eq, or, type SQL } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { PG_UNIQUE_VIOLATION, findPgError } from '../db/errors.js';
import {
  USERS_EMAIL_UNIQUE,
  USERS_USERNAME_UNIQUE,
  users,
  type UserRow,
} from '../db/schema/index.js';
import { ConflictError } from '../lib/errors/index.js';

export interface NewUser {
  /** Lowercase. */
  username: string;
  /** Lowercase. */
  email: string;
  /** bcrypt hash, never the password itself. */
  passwordHash: string;
}

/** Where accounts are stored. */
export interface UsersRepository {
  findUserById(id: string): Promise<UserRow | undefined>;
  findUserByUsername(username: string): Promise<UserRow | undefined>;
  findUserByEmail(email: string): Promise<UserRow | undefined>;
  /** `login` is a username or an email. (A username can't look like an email.) */
  findUserByLogin(login: string): Promise<UserRow | undefined>;
  /** Add an account. 409 USERNAME_TAKEN / EMAIL_TAKEN if either is already used. */
  createUser(input: NewUser): Promise<UserRow>;
}

export const createUsernameTakenError = () =>
  new ConflictError('Username already taken', { code: 'USERNAME_TAKEN' });
export const createEmailTakenError = () =>
  new ConflictError('Email already registered', { code: 'EMAIL_TAKEN' });

// ── Postgres ─────────────────────────────────────────────────────────────────

/** The first user matching `condition`, or undefined. */
async function findUser(condition: SQL | undefined): Promise<UserRow | undefined> {
  const [user] = await getDb().select().from(users).where(condition).limit(1);
  return user;
}

/** The real implementation (exported for its own tests, tests/db/). */
export const postgresUsersRepository: UsersRepository = {
  findUserById: (id) => findUser(eq(users.id, id)),
  findUserByUsername: (username) => findUser(eq(users.username, username)),
  findUserByEmail: (email) => findUser(eq(users.email, email)),
  findUserByLogin: (login) => findUser(or(eq(users.username, login), eq(users.email, login))),

  // The database's unique constraints decide, so two sign-ups with the same name at the same
  // moment can't both succeed.
  async createUser(input) {
    try {
      const [user] = await getDb().insert(users).values(input).returning();
      return user!; // insert … returning always returns the inserted row
    } catch (error) {
      const pg = findPgError(error);
      if (pg?.code === PG_UNIQUE_VIOLATION && pg.constraint === USERS_USERNAME_UNIQUE) {
        throw createUsernameTakenError();
      }
      if (pg?.code === PG_UNIQUE_VIOLATION && pg.constraint === USERS_EMAIL_UNIQUE) {
        throw createEmailTakenError();
      }
      throw error;
    }
  },
};

// ── The active implementation ────────────────────────────────────────────────

let repository: UsersRepository = postgresUsersRepository;

/** Replace where accounts are stored (tests use an in-memory one). */
export function setUsersRepository(replacement: UsersRepository): void {
  repository = replacement;
}

/** The active repository: `getUsersRepository().findUserById(id)`. */
export const getUsersRepository = (): UsersRepository => repository;
