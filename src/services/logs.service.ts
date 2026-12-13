/**
 * Saves log entries in the database (the `logs` table).
 *
 * Entries wait in a list and are saved together every 2 seconds, so logging never slows a
 * request down. If the database can't be reached, those entries are only in the console.
 */
import { logger as rootLogger, setLogListener, type LogEntry } from '../lib/logger/index.js';
import { insertLogs } from '../repositories/logs.repository.js';

const SAVE_INTERVAL_MS = 2_000;

/** More entries than this waiting (database down, or very busy): newer ones are not saved. */
const MAX_WAITING = 1_000;

// Entries about saving logs are not saved themselves: a failed save would cause the next one.
const SERVICE = 'logs';
const logger = rootLogger.child({ service: SERVICE });

let waiting: LogEntry[] = [];
let saving: Promise<void> | undefined;
let timer: NodeJS.Timeout | undefined;
let lastSaveFailed = false;

/** From now on, save every log entry (the server calls this at startup; tests don't). */
export function startSavingLogs(): void {
  setLogListener((entry) => {
    if (entry.details.service !== SERVICE && waiting.length < MAX_WAITING) waiting.push(entry);
  });
  timer = setInterval(() => void saveWaitingLogs(), SAVE_INTERVAL_MS);
  timer.unref(); // this timer alone must not keep the process alive
}

/** Save what is still waiting, then stop (shutdown or crash). Never throws. */
export async function stopSavingLogs(): Promise<void> {
  setLogListener(undefined);
  clearInterval(timer);
  await saving; // one that is already running
  await saveWaitingLogs();
}

function saveWaitingLogs(): Promise<void> {
  saving ??= save().finally(() => {
    saving = undefined;
  });
  return saving;
}

async function save(): Promise<void> {
  if (waiting.length === 0) return;
  const entries = waiting;
  waiting = [];
  try {
    await insertLogs(entries);
    lastSaveFailed = false;
  } catch (error) {
    // Once, not every 2 seconds while the database is down.
    if (!lastSaveFailed) logger.error('could not save logs', { err: error });
    lastSaveFailed = true;
  }
}
