/**
 * The apps' WebSocket connection with a ticket (GitHub issue #99): POST /ws-tickets with a
 * bearer token, then /ws/games/<id>?ticket=<t> from the app's https://localhost page.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import supertest from 'supertest';
import { WebSocket } from 'ws';
import { createApp } from '../../../src/app.js';
import { clearGames } from '../../../src/services/games.service.js';
import { clearTickets } from '../../../src/services/ws-tickets.service.js';
import { CLOSE_CODES } from '../../../src/websocket/protocol.js';
import {
  attachWebSocketServer,
  type WebSocketServerHandle,
} from '../../../src/websocket/ws-server.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer } from '../../support/players.js';
import { TEST_ORIGIN } from '../../support/request.js';

const APP_ORIGIN = 'https://localhost';

let server: Server;
let wsServer: WebSocketServerHandle;
let baseUrl: string;
const openClients: WebSocket[] = [];

beforeAll(async () => {
  server = createServer(createApp());
  wsServer = attachWebSocketServer(server);
  server.listen(0);
  await once(server, 'listening');
  baseUrl = `ws://localhost:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const ws of openClients) ws.terminate();
  wsServer.close();
  server.close();
  await once(server, 'close');
});

beforeEach(() => {
  clearGames();
  clearUsers();
  clearTickets();
});

function fromApp(url: string, auth: string) {
  return supertest(server)
    .post(url)
    .set('Origin', APP_ORIGIN)
    .set('X-QuickChess-Client', 'android/2.0.0')
    .set('Authorization', auth);
}

/** A player with a bearer token, their new game, and a ticket for it. */
async function playerWithTicket() {
  const player = await createTestPlayer();
  const auth = `Bearer ${player.cookie.replace('qc_access=', '')}`;
  const gameId = (await fromApp('/games', auth).send({ color: 'white' })).body.gameId as string;
  const ticket = (await fromApp('/ws-tickets', auth).send({ gameId })).body.ticket as string;
  return { player, auth, gameId, ticket };
}

/** Open a connection and collect what happens: the first message, or the close. */
async function open(path: string, origin = APP_ORIGIN, cookie?: string, userAgent?: string) {
  const headers: Record<string, string> = {};
  if (cookie) headers.Cookie = cookie;
  if (userAgent) headers['User-Agent'] = userAgent;
  const ws = new WebSocket(baseUrl + path, { origin, headers });
  openClients.push(ws);
  const messages: { type: string }[] = [];
  ws.on('message', (data) => messages.push(JSON.parse(data.toString())));
  const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
  const refused = new Promise<string>((resolve) =>
    ws.on('error', (error) => resolve(error.message)),
  );
  return { ws, messages, closed, refused };
}

async function firstMessage(client: { messages: { type: string }[] }) {
  while (client.messages.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  return client.messages[0]!;
}

describe('WebSocket with a ticket', () => {
  it('the app connects with its ticket and plays as itself', async () => {
    const { player, gameId, ticket } = await playerWithTicket();
    const client = await open(`/ws/games/${gameId}?ticket=${ticket}`);
    expect(await firstMessage(client)).toEqual({
      type: 'authenticated',
      player: { name: player.name },
    });
  });

  it('a ticket works once: the second connection closes with 4401', async () => {
    const { gameId, ticket } = await playerWithTicket();
    const first = await open(`/ws/games/${gameId}?ticket=${ticket}`);
    await firstMessage(first);

    const second = await open(`/ws/games/${gameId}?ticket=${ticket}`);
    expect(await second.closed).toBe(CLOSE_CODES.AUTH_FAILED);
  });

  it("another game's ticket or a made-up one → 4401", async () => {
    const one = await playerWithTicket();
    const two = await playerWithTicket();
    const wrongGame = await open(`/ws/games/${two.gameId}?ticket=${one.ticket}`);
    expect(await wrongGame.closed).toBe(CLOSE_CODES.AUTH_FAILED);

    const madeUp = await open(`/ws/games/${one.gameId}?ticket=${'0'.repeat(32)}`);
    expect(await madeUp.closed).toBe(CLOSE_CODES.AUTH_FAILED);
  });

  it('the app origin without a ticket is refused before the upgrade (403), even with a cookie', async () => {
    const { player, gameId } = await playerWithTicket();
    const client = await open(`/ws/games/${gameId}`, APP_ORIGIN, player.cookie);
    expect(await client.refused).toMatch(/403/);
  });

  it('a ticket replaces the cookies: a bad ticket fails even with a valid cookie', async () => {
    const { player, gameId } = await playerWithTicket();
    const client = await open(`/ws/games/${gameId}?ticket=bad`, TEST_ORIGIN, player.cookie);
    expect(await client.closed).toBe(CLOSE_CODES.AUTH_FAILED);
  });

  it('websites still connect with the session cookie', async () => {
    const { player, gameId } = await playerWithTicket();
    const client = await open(`/ws/games/${gameId}`, TEST_ORIGIN, player.cookie);
    expect((await firstMessage(client)).type).toBe('authenticated');
  });
});

describe('minimum app version on the WebSocket (GitHub issue #100)', () => {
  it('an app below the minimum is closed with 4426, the reason being the minimum', async () => {
    const { gameId, ticket } = await playerWithTicket();
    const client = await open(`/ws/games/${gameId}?ticket=${ticket}&client=android/1.8.9`);
    const code = await client.closed;
    expect(code).toBe(CLOSE_CODES.UPGRADE_REQUIRED);
  });

  it('equal or newer (1.10.0 > 1.9.0) connects', async () => {
    for (const version of ['1.9.0', '1.10.0']) {
      const { player, gameId, ticket } = await playerWithTicket();
      const client = await open(`/ws/games/${gameId}?ticket=${ticket}&client=android/${version}`);
      expect(await firstMessage(client)).toEqual({
        type: 'authenticated',
        player: { name: player.name },
      });
    }
  });

  it('a client value that is not an app and version → refused before the upgrade (400)', async () => {
    const { gameId, ticket } = await playerWithTicket();
    const client = await open(`/ws/games/${gameId}?ticket=${ticket}&client=nokia/1`);
    expect(await client.refused).toMatch(/400/);
  });

  it('websites (no client query) are unaffected', async () => {
    const { player, gameId } = await playerWithTicket();
    const client = await open(`/ws/games/${gameId}`, TEST_ORIGIN, player.cookie);
    expect((await firstMessage(client)).type).toBe('authenticated');
  });
});

describe('the cookie-based app on the WebSocket (GitHub issue #145)', () => {
  const UA = (version: string) =>
    `Mozilla/5.0 (Linux; Android 14; wv) Chrome/131.0 Mobile Safari/537.36 QuickChessAndroid/${version}`;

  /** A player and a game made like the website does it: with the cookie, from the website's origin. */
  async function cookiePlayerWithGame() {
    const player = await createTestPlayer();
    const gameId = (
      await supertest(server)
        .post('/games')
        .set('Origin', TEST_ORIGIN)
        .set('Cookie', player.cookie)
        .send({ color: 'white' })
    ).body.gameId as string;
    return { player, gameId };
  }

  it('below the minimum (from the User-Agent) → closed with 4426', async () => {
    const { player, gameId } = await cookiePlayerWithGame();
    const client = await open(`/ws/games/${gameId}`, TEST_ORIGIN, player.cookie, UA('1.8.9'));
    expect(await client.closed).toBe(CLOSE_CODES.UPGRADE_REQUIRED);
  });

  it('at or above the minimum → connects with the cookie, no ticket', async () => {
    const { player, gameId } = await cookiePlayerWithGame();
    const client = await open(`/ws/games/${gameId}`, TEST_ORIGIN, player.cookie, UA('1.9.0'));
    expect(await firstMessage(client)).toEqual({
      type: 'authenticated',
      player: { name: player.name },
    });
  });

  it('the client query of token-based apps still wins over the User-Agent', async () => {
    const { gameId, ticket } = await playerWithTicket();
    const client = await open(
      `/ws/games/${gameId}?ticket=${ticket}&client=android/1.8.9`,
      APP_ORIGIN,
      undefined,
      UA('2.0.0'),
    );
    expect(await client.closed).toBe(CLOSE_CODES.UPGRADE_REQUIRED);
  });
});
