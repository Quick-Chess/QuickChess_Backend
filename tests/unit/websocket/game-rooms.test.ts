import { describe, expect, it } from '@jest/globals';
import type { WebSocket } from 'ws';
import { GameRooms, type Connection } from '../../../src/websocket/game-rooms.js';
import type { MessageRateLimiter } from '../../../src/websocket/message-rate-limiter.js';

let nextId = 0;

/** A connection to this game for this user (the rooms only read gameId, player and role). */
function newConnection(
  gameId: string,
  playerId: string,
  role: 'player' | 'spectator' = 'player',
): Connection {
  return {
    id: `c${++nextId}`,
    socket: {} as WebSocket,
    gameId,
    ip: '203.0.113.7',
    player: { playerId, name: playerId },
    role,
    isAlive: true,
    heldMessages: [],
    rateLimiter: {} as MessageRateLimiter,
  };
}

describe('GameRooms', () => {
  it("a connection enters its own game's room", () => {
    const rooms = new GameRooms();
    const alice = newConnection('GAME1111', 'alice');

    rooms.enter(alice);

    expect(rooms.connectionsIn('GAME1111')).toEqual([alice]);
    expect(rooms.hasPlayer('GAME1111', 'alice')).toBe(true);
    expect(rooms.connectionsIn('GAME2222')).toEqual([]);
  });

  it('each game has its own room', () => {
    const rooms = new GameRooms();
    const alice = newConnection('GAME1111', 'alice');
    const bob = newConnection('GAME1111', 'bob');
    const carol = newConnection('GAME2222', 'carol');

    for (const connection of [alice, bob, carol]) rooms.enter(connection);

    expect(rooms.connectionsIn('GAME1111')).toEqual([alice, bob]);
    expect(rooms.connectionsIn('GAME2222')).toEqual([carol]);
    expect(rooms.hasPlayer('GAME2222', 'alice')).toBe(false);
  });

  it("a player's second tab: the player is present until the last tab leaves", () => {
    const rooms = new GameRooms();
    const tab1 = newConnection('GAME1111', 'alice');
    const tab2 = newConnection('GAME1111', 'alice');
    rooms.enter(tab1);
    rooms.enter(tab2);

    expect(rooms.leave(tab1)).toBe(true);
    expect(rooms.hasPlayer('GAME1111', 'alice')).toBe(true);

    expect(rooms.leave(tab2)).toBe(true);
    expect(rooms.hasPlayer('GAME1111', 'alice')).toBe(false);
    expect(rooms.connectionsIn('GAME1111')).toEqual([]);
  });

  it('leaving without having entered (refused while connecting) changes nothing', () => {
    const rooms = new GameRooms();
    const alice = newConnection('GAME1111', 'alice');
    const refused = newConnection('GAME1111', 'bob');
    rooms.enter(alice);

    expect(rooms.leave(refused)).toBe(false);
    expect(rooms.leave(newConnection('GAME2222', 'carol'))).toBe(false);
    expect(rooms.connectionsIn('GAME1111')).toEqual([alice]);
  });

  it('leaving twice: the second time reports false', () => {
    const rooms = new GameRooms();
    const alice = newConnection('GAME1111', 'alice');
    rooms.enter(alice);

    expect(rooms.leave(alice)).toBe(true);
    expect(rooms.leave(alice)).toBe(false);
  });

  it('spectators (#201): never a present player; counted once per user, however many tabs', () => {
    const rooms = new GameRooms();
    const carolTab1 = newConnection('g1', 'carol', 'spectator');
    const carolTab2 = newConnection('g1', 'carol', 'spectator');
    rooms.enter(newConnection('g1', 'alice'));
    rooms.enter(carolTab1);
    rooms.enter(carolTab2);
    rooms.enter(newConnection('g1', 'dave', 'spectator'));
    rooms.enter(newConnection('g2', 'erin', 'spectator'));

    expect(rooms.hasPlayer('g1', 'carol')).toBe(false);
    expect(rooms.hasPlayer('g1', 'alice')).toBe(true);
    expect(rooms.spectatorIdsIn('g1')).toEqual(new Set(['carol', 'dave']));

    rooms.leave(carolTab1);
    expect(rooms.spectatorIdsIn('g1')).toEqual(new Set(['carol', 'dave']));
    rooms.leave(carolTab2);
    expect(rooms.spectatorIdsIn('g1')).toEqual(new Set(['dave']));
  });

  it('a spectator connection switched to a player counts as that player at once', () => {
    const rooms = new GameRooms();
    const carol = newConnection('g1', 'carol', 'spectator');
    rooms.enter(carol);

    carol.role = 'player';

    expect(rooms.hasPlayer('g1', 'carol')).toBe(true);
    expect(rooms.spectatorIdsIn('g1').size).toBe(0);
  });
});
