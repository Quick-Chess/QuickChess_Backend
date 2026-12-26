/**
 * How many people are watching each live game (GitHub issue #201). The WebSocket layer knows who
 * is connected and keeps this up to date (websocket/ws-server.ts); the games service reads it, so
 * every game view (HTTP and WebSocket) carries the count. A spectator is a signed-in user, counted
 * once however many tabs they have open. Games nobody watches have no entry.
 */
const counts = new Map<string, number>();

export function setSpectatorCount(gameId: string, count: number): void {
  if (count > 0) counts.set(gameId, count);
  else counts.delete(gameId);
}

export function getSpectatorCount(gameId: string): number {
  return counts.get(gameId) ?? 0;
}

/** Spectators on the whole server now, for the admin's live numbers. */
export function countAllSpectators(): number {
  let total = 0;
  for (const count of counts.values()) total += count;
  return total;
}

/** Forget every count. For tests only. */
export function clearSpectatorCounts(): void {
  counts.clear();
}
