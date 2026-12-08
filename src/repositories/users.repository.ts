/**
 * User accounts: the `users` table (src/db/schema/users.ts).
 *
 * The rest of the app only uses the functions exported here. They run against Postgres;
 * tests replace the implementation with an in-memory one (setUsersRepository, see
 * tests/support/memory-repositories.ts), so they run without a database.
 */
import { eq } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { PG_UNIQUE_VIOLATION, pgErrorOf } from '../db/errors.js';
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
  /** Add an account. 409 USERNAME_TAKEN / EMAIL_TAKEN if either is already used. */
  createUser(input: NewUser): Promise<UserRow>;
}

export const usernameTaken = () =>
  new ConflictError('Username already taken', { code: 'USERNAME_TAKEN' });
export const emailTaken = () =>
  new ConflictError('Email already registered', { code: 'EMAIL_TAKEN' });

// ── Postgres ─────────────────────────────────────────────────────────────────

const postgresUsersRepository: UsersRepository = {
  async findUserById(id) {
    const [user] = await getDb().select().from(users).where(eq(users.id, id)).limit(1);
    return user;
  },

  async findUserByUsername(username) {
    const [user] = await getDb().select().from(users).where(eq(users.username, username)).limit(1);
    return user;
  },

  async findUserByEmail(email) {
    const [user] = await getDb().select().from(users).where(eq(users.email, email)).limit(1);
    return user;
  },

  // The database's unique constraints decide, so two sign-ups with the same name at the same
  // moment can't both succeed.
  async createUser(input) {
    try {
      const [user] = await getDb().insert(users).values(input).returning();
      return user!; // insert … returning always returns the inserted row
    } catch (error) {
      const pg = pgErrorOf(error);
      if (pg?.code === PG_UNIQUE_VIOLATION && pg.constraint === USERS_USERNAME_UNIQUE) {
        throw usernameTaken();
      }
      if (pg?.code === PG_UNIQUE_VIOLATION && pg.constraint === USERS_EMAIL_UNIQUE) {
        throw emailTaken();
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

export const findUserById = (id: string) => repository.findUserById(id);
export const findUserByUsername = (username: string) => repository.findUserByUsername(username);
export const findUserByEmail = (email: string) => repository.findUserByEmail(email);
export const createUser = (input: NewUser) => repository.createUser(input);
