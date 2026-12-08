/**
 * Runs before each test file (after setup-env.ts): every test uses the in-memory
 * repositories, never a database.
 */
import { setGamesRepository } from '../src/repositories/games.repository.js';
import { setUsersRepository } from '../src/repositories/users.repository.js';
import { memoryGamesRepository, memoryUsersRepository } from './support/memory-repositories.js';

setUsersRepository(memoryUsersRepository);
setGamesRepository(memoryGamesRepository);
