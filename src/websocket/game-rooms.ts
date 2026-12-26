/**
 * Game rooms — which connections should receive updates for which game.
 *
 * A "room" is the set of connections to one game: its players' and, in a public game, its
 * spectators' (GitHub issue #201). One user with two tabs open is two connections. A connection belongs to one game for its whole life (the game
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
  /** The client's IP, behind nginx too (lib/client-ip.ts, GitHub issue #6): in every log line. */
  ip: string | undefined;
  /** Set once the session cookie and the seat have been checked ('authenticated' was sent). */
  player?: Player;
  /** Set with `player`: the better-auth session it was opened with (GitHub issue #131). */
  session?: ConnectionSession;
  /**
   * Set with `player` (GitHub issue #201): one of the game's players, or a spectator of a public
   * game. A spectator who takes the empty seat becomes a player on this same connection.
   */
  role?: 'player' | 'spectator';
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

/**
 * The session behind a connection. Only its id: the connection closes when that session is
 * signed out or replaced. Its end time isn't kept: a session that runs out never closes a game
 * connection (ws-server.ts, GitHub issue #177).
 */
export interface ConnectionSession {
  /** better-auth's session id. */
  id: string;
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

  /** Does this player have at least one connection in this game's room, as a player? */
  hasPlayer(gameId: string, playerId: string): boolean {
    return this.connectionsIn(gameId).some(
      (c) => c.role === 'player' && c.player?.playerId === playerId,
    );
  }

  /** The users watching this game now (#201), each once however many connections they have. */
  spectatorIdsIn(gameId: string): Set<string> {
    const ids = new Set<string>();
    for (const c of this.connectionsIn(gameId)) {
      if (c.role === 'spectator' && c.player) ids.add(c.player.playerId);
    }
    return ids;
  }

  /** Every connection in this game's room. */
  connectionsIn(gameId: string): Connection[] {
    return [...(this.rooms.get(gameId) ?? [])];
  }
}
