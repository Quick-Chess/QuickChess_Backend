import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { LogEntry } from '../../../src/lib/logger/index.js';

// The repository is replaced before logs.service imports it: no database, and every save is seen.
const insertLogs = jest.fn<(entries: LogEntry[]) => Promise<void>>().mockResolvedValue(undefined);
jest.unstable_mockModule('../../../src/repositories/logs.repository.js', () => ({ insertLogs }));

const { startSavingLogs, stopSavingLogs } = await import('../../../src/services/logs.service.js');
const { logger } = await import('../../../src/lib/logger/index.js');

describe('saving logs in the database', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    insertLogs.mockClear();
  });

  afterEach(async () => {
    await stopSavingLogs();
    jest.useRealTimers();
  });

  it('test database → never saves: no listener, no timer, no insert', async () => {
    expect(startSavingLogs('test')).toBe(false);
    expect(jest.getTimerCount()).toBe(0);

    logger.info('an entry');
    await jest.advanceTimersByTimeAsync(10_000);
    await stopSavingLogs(); // shutdown saves what is waiting: there must be nothing

    expect(insertLogs).not.toHaveBeenCalled();
  });

  it('DATABASE_URL → saves the waiting entries every 2 seconds', async () => {
    expect(startSavingLogs('configured')).toBe(true);

    logger.info('an entry');
    await jest.advanceTimersByTimeAsync(2_000);

    expect(insertLogs).toHaveBeenCalledTimes(1);
    expect(insertLogs.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ details: expect.objectContaining({ message: 'an entry' }) }),
    ]);
  });
});
