/**
 * Create an admin account for the dashboard:
 *
 *   ADMIN_PASSWORD=… npm run admin:create -- <username> <email>
 *
 * The password comes from an environment variable so that it doesn't show up in the list of
 * running programs. It is read here, not in config/env.ts: only this script uses it, and the
 * server must not require it.
 */
import { closeDatabase } from '../db/client.js';
import { logger } from '../lib/logger/index.js';
import { createAdmin } from '../services/admin-auth.service.js';
import { signupSchema } from '../validators/auth.validators.js';

const [username, email] = process.argv.slice(2);

try {
  const admin = signupSchema.parse({ username, email, password: process.env.ADMIN_PASSWORD });
  await createAdmin(admin);
  logger.info('admin created', { adminUsername: admin.username });
} catch (error) {
  logger.error('could not create the admin', { err: error });
  process.exitCode = 1;
} finally {
  await closeDatabase();
}
