import { describe, expect, it } from '@jest/globals';
import { setTimeout as sleep } from 'node:timers/promises';
import { getRequestId, runWithRequestContext } from '../../../../src/lib/request-context/index.js';

describe('request context', () => {
  it('is undefined outside a request', () => {
    expect(getRequestId()).toBeUndefined();
  });

  it('is visible inside the callback, including after awaits', async () => {
    await runWithRequestContext({ requestId: 'abc' }, async () => {
      expect(getRequestId()).toBe('abc');
      await sleep(5);
      expect(getRequestId()).toBe('abc');
    });
  });

  it('keeps concurrent requests isolated from each other', async () => {
    const seen: string[] = [];

    const handle = (id: string, delay: number) =>
      runWithRequestContext({ requestId: id }, async () => {
        await sleep(delay);
        seen.push(`${id}:${getRequestId()}`);
      });

    // B finishes first even though A started first — each still sees its own id.
    await Promise.all([handle('A', 20), handle('B', 5)]);

    expect(seen).toEqual(['B:B', 'A:A']);
  });
});
