/**
 * getClientIp (GitHub issue #6): the WebSocket's copy of Express's rule for `req.ip` behind
 * proxies. Each case is a real request (supertest connects from this machine), answered by an
 * Express app with `trust proxy` set to the same number of hops, so the helper is compared with
 * Express itself.
 */
import { describe, expect, it } from '@jest/globals';
import express from 'express';
import supertest from 'supertest';
import { getClientIp } from '../../../src/lib/client-ip.js';

/** Both answers for one request: Express's `req.ip` and getClientIp's. */
async function readBothIps(trustedHops: number, forwardedFor?: string) {
  const app = express();
  app.set('trust proxy', trustedHops);
  app.get('/', (req, res) => {
    res.json({ express: req.ip, ours: getClientIp(req, trustedHops) });
  });
  const request = supertest(app).get('/');
  if (forwardedFor !== undefined) request.set('X-Forwarded-For', forwardedFor);
  const res = await request;
  return res.body as { express: string; ours: string };
}

/** The address supertest connects from, as Node reports it. */
async function readConnectedAddress(): Promise<string> {
  return (await readBothIps(0)).express;
}

describe('getClientIp', () => {
  it.each([
    [0, undefined],
    [0, '6.6.6.6, 203.0.113.9'],
    [1, undefined],
    [1, '203.0.113.9'],
    [1, '6.6.6.6, 203.0.113.9'],
    [1, '6.6.6.6,203.0.113.9'],
    [1, ' 6.6.6.6 ,  203.0.113.9 '],
    [2, '6.6.6.6, 203.0.113.9'],
    [2, '203.0.113.9'],
    [3, '1.1.1.1, 6.6.6.6, 203.0.113.9'],
    [5, '6.6.6.6, 203.0.113.9'],
    [1, '2001:db8::1'],
  ])('hops %d, X-Forwarded-For %p: the same IP as Express', async (hops, forwardedFor) => {
    const { express, ours } = await readBothIps(hops, forwardedFor);

    expect(ours).toBe(express);
  });

  it('1 hop (one nginx): the address nginx appended; what the client sent is ignored', async () => {
    expect((await readBothIps(1, '6.6.6.6, 203.0.113.9')).ours).toBe('203.0.113.9');
  });

  it('0 hops: the connected address; the header is ignored', async () => {
    const connected = await readConnectedAddress();

    expect((await readBothIps(0, '6.6.6.6, 203.0.113.9')).ours).toBe(connected);
  });

  it('1 hop without the header (a direct request): the connected address', async () => {
    const connected = await readConnectedAddress();

    expect((await readBothIps(1)).ours).toBe(connected);
  });

  it('more hops than proxies: the client chooses its IP (why the setting must be exact)', async () => {
    expect((await readBothIps(2, '6.6.6.6, 203.0.113.9')).ours).toBe('6.6.6.6');
  });
});
