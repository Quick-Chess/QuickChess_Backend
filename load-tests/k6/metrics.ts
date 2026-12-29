/**
 * The load test's own measurements (GitHub issue #257), next to k6's built-in ones
 * (http_req_duration, ws_sessions, …). Times are in milliseconds.
 */
import { Counter, Rate, Trend } from 'k6/metrics';

/** A move sent → the mover's new game_state. */
export const moveRoundTrip = new Trend('move_round_trip', true);
/** A move sent → the opponent's new game_state (a game between people). */
export const moveDelivered = new Trend('move_delivered', true);
/** The player's move confirmed → the bot's move arrived (includes its think time). */
export const botAnswer = new Trend('bot_answer', true);
/** Play pressed → the game started (matchmaking). */
export const pairTime = new Trend('pair_time', true);
/** A connection opened → 'authenticated'. */
export const wsConnect = new Trend('ws_connect', true);
/** The reconnect storm: a new connection opened → its game_state. */
export const reconnectTime = new Trend('reconnect_time', true);
/** One sign-in request. */
export const signInTime = new Trend('sign_in_time', true);
/** game_state messages received by spectators. */
export const spectatorUpdates = new Counter('spectator_updates');
/** Games played to the end. */
export const gamesPlayed = new Counter('games_played');
/** Refused on purpose by a limit (tag `reason`): 429, a full cap. Not a failure. */
export const refused = new Counter('refused');
/** Each step a script takes (tag `action`): true when it failed. */
export const failedActions = new Rate('failed_actions');
/** 'error' messages from the server (tag `code`). */
export const appErrors = new Counter('app_errors');
