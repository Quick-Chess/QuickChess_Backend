/**
 * Game events — lets the services announce "this game changed" without knowing who listens.
 *
 * The games service emits; the WebSocket layer listens and pushes the new state to
 * the players' browsers. This keeps services free of any WebSocket code.
 */
import { EventEmitter } from 'node:events';
import type { Game } from '../game/types.js';

const emitter = new EventEmitter();
const GAME_UPDATED = 'game-updated';
const GAME_REMOVED = 'game-removed';

/** Announce that a game's state changed (someone joined, a move was made, ...). */
export function emitGameUpdated(game: Game): void {
  emitter.emit(GAME_UPDATED, game);
}

/** Listen for game changes. Returns a function that stops listening. */
export function onGameUpdated(listener: (game: Game) => void): () => void {
  emitter.on(GAME_UPDATED, listener);
  return () => {
    emitter.off(GAME_UPDATED, listener);
  };
}

/**
 * Announce that a game left server memory (cancelled, removed, or its rematch window ended).
 * Sent after the game's last update, so the players first see the final state.
 */
export function emitGameRemoved(gameId: string): void {
  emitter.emit(GAME_REMOVED, gameId);
}

/** Listen for games leaving memory. Returns a function that stops listening. */
export function onGameRemoved(listener: (gameId: string) => void): () => void {
  emitter.on(GAME_REMOVED, listener);
  return () => {
    emitter.off(GAME_REMOVED, listener);
  };
}
