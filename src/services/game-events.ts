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
const GAME_SAVED = 'game-saved';
const SEAT_TAKEN = 'seat-taken';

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

/** A finished game's save, done: whether it is in the database (GitHub issue #221). */
export interface GameSaved {
  gameId: string;
  saved: boolean;
}

/**
 * Announce that a finished game's save is done (saved or not). Sent after the result and before
 * the game leaves memory (#221): the players learn whether the game is in their past games.
 */
export function emitGameSaved(event: GameSaved): void {
  emitter.emit(GAME_SAVED, event);
}

/** Listen for finished games' saves. Returns a function that stops listening. */
export function onGameSaved(listener: (event: GameSaved) => void): () => void {
  emitter.on(GAME_SAVED, listener);
  return () => {
    emitter.off(GAME_SAVED, listener);
  };
}

/**
 * Why a game left memory: 'removed' (it finished, or a waiting game was cancelled or removed) or
 * 'search_expired' (a Play search found nobody in time, #242: its page is told so).
 */
export type GameRemovedReason = 'removed' | 'search_expired';

/**
 * Announce that a game left server memory (it finished, or it was cancelled or removed).
 * Sent after the game's last update, so the players first see the final state.
 */
export function emitGameRemoved(gameId: string, reason: GameRemovedReason = 'removed'): void {
  emitter.emit(GAME_REMOVED, gameId, reason);
}

/** Listen for games leaving memory. Returns a function that stops listening. */
export function onGameRemoved(
  listener: (gameId: string, reason: GameRemovedReason) => void,
): () => void {
  emitter.on(GAME_REMOVED, listener);
  return () => {
    emitter.off(GAME_REMOVED, listener);
  };
}

/** A player who now has a seat in a game: its creator, or the player who joined it. */
export interface SeatTaken {
  gameId: string;
  playerId: string;
}

/**
 * Announce that a player took a seat (created a game, against a person or the computer, or
 * joined one). The WebSocket layer stops their watching elsewhere: one game per player (#175).
 */
export function emitSeatTaken(seat: SeatTaken): void {
  emitter.emit(SEAT_TAKEN, seat);
}

/** Listen for seats taken. Returns a function that stops listening. */
export function onSeatTaken(listener: (seat: SeatTaken) => void): () => void {
  emitter.on(SEAT_TAKEN, listener);
  return () => {
    emitter.off(SEAT_TAKEN, listener);
  };
}
