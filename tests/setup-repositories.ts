/**
 * Runs before each test file (after setup-env.ts): every test uses the in-memory
 * repositories, never a database.
 */
import { setAdminUsersRepository } from '../src/repositories/admin-users.repository.js';
import { setGamesRepository } from '../src/repositories/games.repository.js';
import {
  createMemorySnapshotsRepository,
  setInsightSnapshotsRepository,
  setInsightsRepository,
} from '../src/repositories/insights.repository.js';
import { setRefreshTokensRepository } from '../src/repositories/refresh-tokens.repository.js';
import { setUsersRepository } from '../src/repositories/users.repository.js';
import {
  memoryAdminUsersRepository,
  memoryGamesRepository,
  memoryInsightsRepository,
  memoryRefreshTokensRepository,
  memoryUsersRepository,
} from './support/memory-repositories.js';

setUsersRepository(memoryUsersRepository);
setRefreshTokensRepository(memoryRefreshTokensRepository);
setGamesRepository(memoryGamesRepository);
setAdminUsersRepository(memoryAdminUsersRepository);
setInsightsRepository(memoryInsightsRepository);
setInsightSnapshotsRepository(createMemorySnapshotsRepository());
