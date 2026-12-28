/**
 * The open WebSocket connections: what the server knows about each, and the one map that holds
 * them all, `connectionsBySocket` (GitHub issue #220), with the lookups read from it. Kept apart
 * from ws-server.ts so services can ask (e.g. account deletion, #216) without importing the server.
 *
 * There are no rooms: a game's connections are the ones whose `gameId` is that game. A connection
 * belongs to one game for its whole life (the game id is in the URL it was opened with), and one
 * user has at most one connection per game: opening the game again (another device or tab) takes
 * it over, and the older connection is closed.
 */
import type { RawData, WebSocket } from 'ws';
import type { Player } from '../game/types.js';
import type { MessageRateLimiter } from './message-rate-limiter.js';

/** Who a connection is in its game. */
export type ConnectionRole = 'player' | 'spectator' | 'visitor';

/** One open connection. */
export interface Connection {
  /** A short random id that tells connections apart in the logs (`conn`). */
  id: string;
  socket: WebSocket;
  /** The game this connection was opened for (from the URL /ws/games/<gameId>). */
  gameId: string;
  /** The client's IP, behind nginx too (lib/client-ip.ts, GitHub issue #6): in every log line. */
  ip: string | undefined;
  /** Set once the session and the game have been checked ('authenticated' was sent). */
  player?: Player;
  /**
   * Set with `player`: one of the game's players (#86), a spectator of a public game (#201), or a
   * visitor (#222): someone who isn't in the game yet and was offered to join it (`seat_available`)
   * or to watch it (`seat_taken`), and gets no game updates until they do. A visitor or spectator
   * who takes the empty seat becomes a player on this same connection. A connection without a
   * role is still being checked: it receives nothing yet.
   */
  role?: ConnectionRole;
  /** A visitor's offer (#222): 'join' (an empty seat; `canWatch` too if public) or 'watch'. */
  offer?: 'join' | 'watch';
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

/** Every open connection, by its socket: the WebSocket layer's only map (GitHub issue #220). */
export const connectionsBySocket = new Map<WebSocket, Connection>();

/**
 * The connections of a game that were accepted (they have a role): its players', spectators' and
 * visitors'. Connections still being checked receive nothing yet.
 */
export function connectionsIn(gameId: string): Connection[] {
  const found: Connection[] = [];
  for (const connection of connectionsBySocket.values()) {
    if (connection.gameId === gameId && connection.role) found.push(connection);
  }
  return found;
}

/**
 * The connections that hear the game (its players and spectators), not visitors still deciding
 * (#222): they see nothing of the game until they join or watch.
 */
export function audienceOf(gameId: string): Connection[] {
  return connectionsIn(gameId).filter((c) => c.role !== 'visitor');
}

/** Does this user have an accepted connection to this game, in this role? */
export function hasConnection(gameId: string, playerId: string, role: ConnectionRole): boolean {
  return connectionsIn(gameId).some((c) => c.role === role && c.player?.playerId === playerId);
}

/**
 * One of this user's open connections, in any game and any role, or undefined if they have none
 * (GitHub issue #216: an account is deleted only when nothing on the WebSocket involves it).
 */
export function findConnectionOf(
  playerId: string,
): { gameId: string; role: ConnectionRole } | undefined {
  for (const { gameId, role, player } of connectionsBySocket.values()) {
    if (role && player?.playerId === playerId) return { gameId, role };
  }
  return undefined;
}

/** Ids of the players with a game open, for "online now" (#106); they never leave the server. */
export function playerIdsInGames(): Set<string> {
  const players = new Set<string>();
  for (const { player, role } of connectionsBySocket.values()) {
    if (player && role === 'player') players.add(player.playerId);
  }
  return players;
}

/**
 * Players with at least one open connection, and the connections. The browser connects only on
 * the game page, so this counts players who have a game open.
 */
export function countPlayersInGames(): { players: number; connections: number } {
  const players = playerIdsInGames();
  return { players: players.size, connections: connectionsBySocket.size };
}
