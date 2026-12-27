/**
 * The Android app on the WebSocket (GitHub issue #157): it connects like the website, with its
 * session cookie from the website's origin. Its version comes from the User-Agent (#145); the old
 * ticket, `?client=` and `https://localhost` origin are gone. setup-env: MIN_ANDROID_VERSION=1.9.0.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocket } from 'ws';
import { createApp } from '../../../src/app.js';
import { gameManager } from '../../../src/services/game-manager.js';
import {
  attachWebSocketServer,
  type WebSocketServerHandle,
} from '../../../src/websocket/ws-server.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer, type TestPlayer } from '../../support/players.js';
import { request, TEST_ORIGIN } from '../../support/request.js';

interface Message {
  type: string;
}

let server: Server;
let wsServer: WebSocketServerHandle;
let baseUrl: string;
const clients: WebSocket[] = [];

beforeEach(async () => {
  gameManager.clear();
  clearUsers();
  server = createServer(createApp());
  wsServer = attachWebSocketServer(server);
  server.listen(0);
  await once(server, 'listening');
  baseUrl = `ws://localhost:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const ws of clients.splice(0)) ws.terminate();
  wsServer.close();
  server.close();
  await once(server, 'close');
});

/** A player with a waiting game of their own. */
async function playerWithGame() {
  const player = await createTestPlayer();
  const res = await request(server)
    .post('/games')
    .set('Cookie', player.cookie)
    .send({ color: 'white' });
  return { player, gameId: res.body.gameId as string };
}

interface ConnectOptions {
  player?: TestPlayer;
  userAgent?: string;
  origin?: string;
  query?: string;
}

/** Opens a socket; resolves with the first message, or with the close if that comes first. */
async function connect(gameId: string, options: ConnectOptions = {}) {
  const headers: Record<string, string> = {};
  if (options.player) headers.Cookie = options.player.cookie;
  if (options.userAgent) headers['User-Agent'] = options.userAgent;
  const ws = new WebSocket(`${baseUrl}/ws/games/${gameId}${options.query ?? ''}`, {
    origin: options.origin ?? TEST_ORIGIN,
    headers,
  });
  clients.push(ws);
  return new Promise<{ message?: Message; close?: { code: number; reason: string } }>(
    (resolve, reject) => {
      ws.once('message', (data) => resolve({ message: JSON.parse(data.toString()) as Message }));
      ws.once('close', (code, reason) => resolve({ close: { code, reason: reason.toString() } }));
      ws.once('error', reject);
    },
  );
}

describe('the app version from the User-Agent', () => {
  it('an app below the minimum is closed with 4426 and the minimum as the reason', async () => {
    const { player, gameId } = await playerWithGame();
    const result = await connect(gameId, {
      player,
      userAgent: 'Mozilla/5.0 (Linux; Android 14) QuickChessAndroid/1.8.9',
    });
    expect(result.close).toEqual({ code: 4426, reason: '1.9.0' });
  });

  it('an app at the minimum connects with its cookie', async () => {
    const { player, gameId } = await playerWithGame();
    const result = await connect(gameId, {
      player,
      userAgent: 'Mozilla/5.0 (Linux; Android 14) QuickChessAndroid/1.9.0',
    });
    expect(result.message?.type).toBe('authenticated');
  });

  it('the old ?client= parameter is ignored: a low version there is not 4426', async () => {
    const { player, gameId } = await playerWithGame();
    const result = await connect(gameId, { player, query: '?client=android/1.0.0' });
    expect(result.message?.type).toBe('authenticated');
  });
});

describe('the old ticket login is removed', () => {
  it('a ?ticket= next to the cookie is ignored; the cookie authenticates', async () => {
    const { player, gameId } = await playerWithGame();
    const result = await connect(gameId, { player, query: '?ticket=abcdefghijklmnop' });
    expect(result.message?.type).toBe('authenticated');
  });

  it('a ?ticket= without a cookie is not a session: 4401', async () => {
    const { gameId } = await playerWithGame();
    const result = await connect(gameId, { query: '?ticket=abcdefghijklmnop' });
    expect(result.close?.code).toBe(4401);
  });

  it('the old app origin (https://localhost) is refused before the upgrade: HTTP 403', async () => {
    const { player, gameId } = await playerWithGame();
    const ws = new WebSocket(`${baseUrl}/ws/games/${gameId}`, {
      origin: 'https://localhost',
      headers: { Cookie: player.cookie },
    });
    const [error] = (await once(ws, 'error')) as [Error];
    expect(error.message).toBe('Unexpected server response: 403');
  });
});
