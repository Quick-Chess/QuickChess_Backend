/**
 * Runs before each test file (after setup-env.ts): every test uses the in-memory repositories
 * and better-auth on memory (support/test-auth.ts), never a database.
 */
import { setAuth } from '../src/auth/auth.js';
import { setAdminUsersRepository } from '../src/repositories/admin-users.repository.js';
import { setGamesRepository } from '../src/repositories/games.repository.js';
import {
  createMemorySnapshotsRepository,
  setInsightSnapshotsRepository,
  setInsightsRepository,
} from '../src/repositories/insights.repository.js';
import {
  memoryAdminUsersRepository,
  memoryGamesRepository,
  memoryInsightsRepository,
} from './support/memory-repositories.js';
import { testAuth } from './support/test-auth.js';

setAuth(testAuth);
setGamesRepository(memoryGamesRepository);
setAdminUsersRepository(memoryAdminUsersRepository);
setInsightsRepository(memoryInsightsRepository);
setInsightSnapshotsRepository(createMemorySnapshotsRepository());
