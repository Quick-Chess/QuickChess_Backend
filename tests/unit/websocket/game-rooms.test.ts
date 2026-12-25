import { describe, expect, it } from '@jest/globals';
import type { WebSocket } from 'ws';
import { GameRooms, type Connection } from '../../../src/websocket/game-rooms.js';
import type { MessageRateLimiter } from '../../../src/websocket/message-rate-limiter.js';

let nextId = 0;

/** A connection to this game for this player (the rooms only read gameId and player). */
function newConnection(gameId: string, playerId: string): Connection {
  return {
    id: `c${++nextId}`,
    socket: {} as WebSocket,
    gameId,
    ip: '203.0.113.7',
    player: { playerId, name: playerId },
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
});
