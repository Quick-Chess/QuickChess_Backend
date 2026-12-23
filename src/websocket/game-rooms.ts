/**
 * Game rooms — which connections should receive updates for which game.
 *
 * A "room" is the set of connections to one game (normally the two players; one player with two
 * tabs open is two connections). A connection belongs to one game for its whole life (the game
 * id is in the URL it was opened with), and is in that game's room once its session and seat
 * were checked.
 */
import type { RawData, WebSocket } from 'ws';
import type { Player } from '../game/types.js';
import type { MessageRateLimiter } from './message-rate-limiter.js';

/** One browser connection, and what the server knows about it. */
export interface Connection {
  /** Short id ("c1", "c2", …) that tells connections apart in the error logs. */
  id: string;
  socket: WebSocket;
  /** The game this connection was opened for (from the URL /ws/games/<gameId>). */
  gameId: string;
  /** Set once the session cookie and the seat have been checked ('authenticated' was sent). */
  player?: Player;
  /** Set with `player`: the better-auth session it was opened with (GitHub issue #131). */
  session?: ConnectionSession;
  /**
   * Messages that arrived while the session was still being checked, handled in order once
   * 'authenticated' is sent and dropped if the connection is refused (ws-server.ts). Empty after.
   */
  heldMessages: HeldMessage[];
  /** Heartbeat: set to false before each ping, back to true when the pong arrives. */
  isAlive: boolean;
  /** How many messages this connection may still send (GitHub issue #1). */
  rateLimiter: MessageRateLimiter;
}

/** A message as `ws` delivered it, kept until the connection is accepted. */
export interface HeldMessage {
  data: RawData;
  isBinary: boolean;
}

/** The session behind a connection. */
export interface ConnectionSession {
  /** better-auth's session id: the connection closes when that session ends. */
  id: string;
  /**
   * When the session ends unless it is used (ms since 1970). Sessions are renewed by use, so
   * after this time the session is read again before the connection is closed (ws-server.ts).
   */
  expiresAt: number;
  /** The connection request's Cookie header, to read the session again. Kept in memory only. */
  cookie: string;
  /** A second read is under way (at most one at a time). */
  checking: boolean;
}

export class GameRooms {
  private readonly rooms = new Map<string, Set<Connection>>();

  /** Put the connection in its game's room. */
  enter(connection: Connection): void {
    let room = this.rooms.get(connection.gameId);
    if (!room) {
      room = new Set();
      this.rooms.set(connection.gameId, room);
    }
    room.add(connection);
  }

  /**
   * Take the connection out of its game's room. Empty rooms are deleted. Returns false if it
   * was not in the room (e.g. refused before entering).
   */
  leave(connection: Connection): boolean {
    const room = this.rooms.get(connection.gameId);
    if (!room?.delete(connection)) return false;
    if (room.size === 0) this.rooms.delete(connection.gameId);
    return true;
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
