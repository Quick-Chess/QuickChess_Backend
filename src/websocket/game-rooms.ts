/**
 * Game rooms — which connections should receive updates for which game.
 *
 * A "room" is the set of connections that entered a game (normally the two players; one
 * player with two tabs open is two connections). Each connection is in at most one room.
 */
import type { WebSocket } from 'ws';
import type { Player } from '../game/types.js';
import type { MessageRateLimiter } from './message-rate-limiter.js';

/** One browser connection, and what the server knows about it. */
export interface Connection {
  /** Short id ("c1", "c2", …) that tells connections apart in the error logs. */
  id: string;
  socket: WebSocket;
  /** Set once the session cookie has been checked ('authenticated' was sent). */
  player?: Player;
  /**
   * Set with `player`: when the access token runs out (ms since 1970). After that the
   * connection is closed with TOKEN_EXPIRED (GitHub issue #2).
   */
  sessionExpiresAt?: number;
  /** The game this connection entered, if any. */
  gameId?: string;
  /** Heartbeat: set to false before each ping, back to true when the pong arrives. */
  isAlive: boolean;
  /** How many messages this connection may still send (GitHub issue #1). */
  rateLimiter: MessageRateLimiter;
}

export class GameRooms {
  private readonly rooms = new Map<string, Set<Connection>>();

  /** Put the connection in this game's room (leaving its previous room, if any). */
  enter(connection: Connection, gameId: string): void {
    this.leave(connection);

    let room = this.rooms.get(gameId);
    if (!room) {
      room = new Set();
      this.rooms.set(gameId, room);
    }
    room.add(connection);
    connection.gameId = gameId;
  }

  /** Take the connection out of its room. Empty rooms are deleted. */
  leave(connection: Connection): void {
    const { gameId } = connection;
    if (gameId === undefined) return;

    const room = this.rooms.get(gameId);
    room?.delete(connection);
    if (room?.size === 0) this.rooms.delete(gameId);
    connection.gameId = undefined;
  }

  /** Does this player have at least one connection in this game's room? */
  hasPlayer(gameId: string, playerId: string): boolean {
    return this.connectionsIn(gameId).some((c) => c.player?.playerId === playerId);
  }

  /** Every connection in this game's room. */
  connectionsIn(gameId: string): Connection[] {
    return [...(this.rooms.get(gameId) ?? [])];
  }
}
