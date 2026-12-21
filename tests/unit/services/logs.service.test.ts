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

  it('a database that can’t save: reports it once, not every 2 seconds, and recovers', async () => {
    // Error lines go to console.error (muted in tests): count the ones about saving.
    const stderr = jest.spyOn(globalThis.console, 'error').mockImplementation(() => {});
    const saveErrors = () =>
      stderr.mock.calls.filter(([line]) => String(line).includes('could not save logs')).length;
    try {
      insertLogs.mockRejectedValue(new Error('database down'));
      expect(startSavingLogs('configured')).toBe(true);

      logger.info('first');
      await jest.advanceTimersByTimeAsync(2_000);
      logger.info('second');
      await jest.advanceTimersByTimeAsync(2_000);
      expect(insertLogs).toHaveBeenCalledTimes(2);
      expect(saveErrors()).toBe(1); // once, while the database stays down

      insertLogs.mockResolvedValue(undefined);
      logger.info('third');
      await jest.advanceTimersByTimeAsync(2_000);
      expect(insertLogs).toHaveBeenCalledTimes(3);

      insertLogs.mockRejectedValue(new Error('down again'));
      logger.info('fourth');
      await jest.advanceTimersByTimeAsync(2_000);
      expect(saveErrors()).toBe(2); // a new outage is reported again
    } finally {
      stderr.mockRestore();
      insertLogs.mockResolvedValue(undefined);
    }
  });
});
