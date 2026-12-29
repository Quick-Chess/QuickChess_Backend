/**
 * The live load-test dashboard (GitHub issue #264): runs one k6 scenario and shows every
 * measurement on a page that updates every 2 seconds, with the server's own numbers beside them.
 *
 *   npx tsx scripts/load/dashboard.ts load-tests/scenarios/human-games.ts [more k6 options]
 *
 * Then open http://127.0.0.1:5680. The scenario's settings come from the environment, as for
 * `k6 run` (BASE_URL, ORIGIN, LOADTEST_COUNT, LOADTEST_PASSWORD, PROFILE, TARGET, …: see
 * docs/performance.md); options after the scenario go to k6 as they are (`--env NAME=value`).
 *
 *   K6              the k6 program (default: k6, on the PATH)
 *   DASHBOARD_PORT  the page's port (default 5680)
 *   DASHBOARD_HOST  where it listens: 127.0.0.1, this computer only (the default), or 0.0.0.0,
 *                   every device on the same network too (#269)
 *
 * How it works:
 * - k6 runs with `--out json=-`: every measurement as one JSON line on its output, grouped here
 *   in 5-second buckets (load-tests/lib/live-stats.ts). Its other output is printed as usual.
 * - Every 10 s it reads GET /insights/summary (#262: CPU, memory, swap, event-loop delay,
 *   database, connections, live games) as the last load-test account, which the scenarios never
 *   use (run.ts keeps it out). Without LOADTEST_PASSWORD, the server part stays empty.
 * - It also measures this computer's CPU: a busy load generator makes the server look slow.
 * - When k6 ends, the final page is saved in load-tests/results/ to open later, and the page
 *   keeps being served until Ctrl+C.
 *
 * By default the page listens only on 127.0.0.1, so nobody else on the network can read it. With
 * DASHBOARD_HOST=0.0.0.0 anyone on the same network can: the page and its feed only read, and
 * hold no password or sign-in cookie.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { accountName, DEFAULT_PREFIX } from '../../load-tests/lib/accounts.js';
import {
  dashboardUrls,
  isEveryNetwork,
  LiveStats,
  parseK6Line,
  parseThreshold,
  serverEvents,
  serverSample,
  type BucketView,
  type DashboardEvent,
  type ServerSample,
} from '../../load-tests/lib/live-stats.js';

// ── Settings ─────────────────────────────────────────────────────────────────

const [scenario, ...k6Options] = process.argv.slice(2);
if (!scenario) {
  console.error(
    'Usage: npx tsx scripts/load/dashboard.ts load-tests/scenarios/<scenario>.ts [k6 options]',
  );
  process.exit(2);
}

const K6 = process.env.K6 ?? 'k6';
const PORT = Number(process.env.DASHBOARD_PORT ?? 5680);
const HOST = process.env.DASHBOARD_HOST?.trim() || '127.0.0.1';
const URLS = dashboardUrls(HOST, PORT, os.networkInterfaces());
const BASE_URL = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
const ORIGIN = process.env.ORIGIN ?? 'http://localhost:5173';
const PREFIX = process.env.LOADTEST_PREFIX ?? DEFAULT_PREFIX;
const COUNT = Number(process.env.LOADTEST_COUNT ?? 0);
const PASSWORD = process.env.LOADTEST_PASSWORD ?? '';
const PROFILE = process.env.PROFILE ?? 'smoke';
const BUCKET_MS = 5000;
const SERVER_EVERY_MS = 10_000;
const PUSH_EVERY_MS = 2000;
const PAGE = new URL('../../load-tests/dashboard/index.html', import.meta.url);
const RESULTS = new URL('../../load-tests/results/', import.meta.url);

// ── State ────────────────────────────────────────────────────────────────────

const stats = new LiveStats(BUCKET_MS);
const serverSamples: ServerSample[] = [];
const localSamples: { t: number; cpu: number | null }[] = [];
const events: DashboardEvent[] = [];
const meta = {
  scenario: path.basename(scenario, path.extname(scenario)),
  profile: PROFILE,
  target: process.env.TARGET ?? null,
  baseUrl: BASE_URL,
  startedAt: Date.now(),
  endedAt: null as number | null,
  status: 'running' as 'running' | 'finished' | 'failed',
  exitCode: null as number | null,
  bucketMs: BUCKET_MS,
  monitorAccount: COUNT > 0 && PASSWORD ? accountName(PREFIX, COUNT) : null,
  localCores: os.cpus().length,
};

function addEvent(event: DashboardEvent): void {
  events.push(event);
  if (events.length > 500) events.splice(0, events.length - 500);
  broadcast('event', event);
}

// ── The page and its live updates (Server-Sent Events) ─────────────────────────

const clients = new Set<http.ServerResponse>();

function broadcast(type: string, data: unknown): void {
  const message = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of clients) client.write(message);
}

function snapshot() {
  return {
    meta,
    buckets: stats.allBuckets(),
    totals: stats.totals(),
    thresholds: stats.thresholds(),
    server: serverSamples,
    local: localSamples,
    events,
  };
}

const server = http.createServer((request, response) => {
  if (request.url === '/events') {
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    response.write(`event: init\ndata: ${JSON.stringify(snapshot())}\n\n`);
    clients.add(response);
    request.on('close', () => clients.delete(response));
    return;
  }
  if (request.url === '/' || request.url === '/index.html') {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(readFileSync(PAGE));
    return;
  }
  response.writeHead(404).end();
});

// k6 starts only once the page is listening: a port in use stops here, before any load.
server.on('error', (error: NodeJS.ErrnoException) => {
  console.error(
    error.code === 'EADDRINUSE'
      ? `Port ${PORT} is in use (another dashboard?). Set DASHBOARD_PORT to another port.`
      : `The dashboard could not start: ${error.message}`,
  );
  process.exit(1);
});

let k6: ChildProcess | undefined;

server.listen(PORT, HOST, () => {
  console.log(`Live dashboard: ${URLS[0]}`);
  if (isEveryNetwork(HOST)) {
    for (const url of URLS.slice(1)) console.log(`  on this network: ${url}`);
    console.log(
      '  Anyone on this network can read it (DASHBOARD_HOST). It only reads, no password.',
    );
  }
  k6 = startK6();
});

// ── k6 ───────────────────────────────────────────────────────────────────────

function startK6(): ChildProcess {
  const k6 = spawn(
    K6,
    [
      'run',
      // No progress bar: k6 draws it on the same output as the measurements, cutting lines.
      '--quiet',
      '--out',
      'json=-',
      // Fewer tags on each measurement: k6's output stays small during a long run.
      '--system-tags=scenario,name,status,method,error_code,expected_response',
      ...k6Options,
      scenario!,
    ],
    { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  readline.createInterface({ input: k6.stdout! }).on('line', (line) => {
    const parsed = parseK6Line(line);
    if (parsed) stats.addLine(parsed);
    else process.stdout.write(`${line}\n`);
  });

  // k6's log (console.warn from the scenarios, k6's own warnings): printed, and the warnings and
  // errors listed on the page, each text at most once every 10 s.
  const lastShown = new Map<string, number>();
  readline.createInterface({ input: k6.stderr! }).on('line', (line) => {
    process.stderr.write(`${line}\n`);
    const level = /level=(\w+)/.exec(line)?.[1];
    if (level !== 'warning' && level !== 'error') return;
    const text = (/msg="((?:[^"\\]|\\.)*)"/.exec(line)?.[1] ?? line).replace(/\\"/g, '"');
    const key = text.replace(/vu \d+/, 'vu N').replace(/\b[A-Za-z0-9]{8}\b/g, '…');
    const now = Date.now();
    if ((lastShown.get(key) ?? 0) > now - 10_000) return;
    lastShown.set(key, now);
    addEvent({ t: now, level: level === 'error' ? 'critical' : 'warning', text });
  });

  k6.on('error', (error) => {
    console.error(`Could not start k6 (${K6}): ${error.message}. Set K6 to its path.`);
    meta.status = 'failed';
  });

  k6.on('exit', (code) => {
    meta.exitCode = code;
    meta.endedAt = Date.now();
    meta.status = code === 0 ? 'finished' : 'failed';
    const outcome =
      code === 0
        ? 'k6 finished: every threshold passed'
        : code === 99
          ? 'k6 finished: a threshold failed'
          : `k6 stopped (exit code ${code})`;
    addEvent({ t: Date.now(), level: code === 0 ? 'info' : 'warning', text: outcome });
    push();
    setTimeout(() => {
      void readServer().finally(() => {
        push();
        saveFinalPage();
        console.log(`\nThe dashboard is still at ${URLS.join(' and ')}. Ctrl+C to stop.`);
      });
    }, 1000);
  });

  return k6;
}

// ── Thresholds crossed, per bucket ─────────────────────────────────────────────

const failing = new Set<string>();

function checkThresholds(bucket: BucketView): void {
  for (const [metric, expressions] of Object.entries(stats.thresholds())) {
    for (const expression of expressions) {
      const rule = parseThreshold(expression);
      if (!rule) continue;
      let value: number | undefined;
      if (rule.stat === 'rate') {
        const rate = bucket.rates[metric];
        value = rate && rate.total > 0 ? rate.fails / rate.total : undefined;
      } else if (rule.stat === 'count') value = bucket.counters[metric];
      else value = bucket.trends[metric]?.[rule.stat];
      if (value === undefined || Number.isNaN(value)) continue;
      const key = `${metric} ${expression}`;
      const passes = rule.below ? value < rule.limit : value > rule.limit;
      const shown = rule.stat === 'rate' ? `${(value * 100).toFixed(1)} %` : `${Math.round(value)}`;
      if (!passes && !failing.has(key)) {
        failing.add(key);
        addEvent({
          t: bucket.t,
          level: 'warning',
          text: `${metric}: ${shown} in 5 s, over its threshold ${expression}`,
        });
      } else if (passes && failing.has(key)) {
        failing.delete(key);
        addEvent({ t: bucket.t, level: 'info', text: `${metric} back within ${expression}` });
      }
    }
  }
}

let lastChecked = 0;
let pushes = 0;
/** The latest view of each bucket not checked yet against the thresholds. */
const unchecked = new Map<number, BucketView>();

function push(): void {
  const changed = stats.changedBuckets();
  if (changed.length > 0) broadcast('buckets', changed);
  for (const bucket of changed) if (bucket.t > lastChecked) unchecked.set(bucket.t, bucket);
  // A bucket is complete once the next one has started (points arrive up to ~1 s late).
  const complete = [...unchecked.values()]
    .filter((bucket) => bucket.t + BUCKET_MS * 2 <= Date.now() || meta.endedAt !== null)
    .sort((a, b) => a.t - b.t);
  for (const bucket of complete) {
    checkThresholds(bucket);
    lastChecked = bucket.t;
    unchecked.delete(bucket.t);
  }
  // The whole run's numbers sort every measurement so far: every 10 s is enough.
  if (pushes++ % 5 === 0 || meta.endedAt !== null) broadcast('totals', stats.totals());
  broadcast('thresholds', stats.thresholds());
  broadcast('meta', meta);
}

const pushTimer = setInterval(push, PUSH_EVERY_MS);

// ── The server's numbers ───────────────────────────────────────────────────────

let cookie: string | undefined;

async function signIn(): Promise<void> {
  const response = await fetch(`${BASE_URL}/api/auth/sign-in/username`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: ORIGIN },
    body: JSON.stringify({ username: meta.monitorAccount, password: PASSWORD }),
  });
  const session = response.headers
    .getSetCookie()
    .map((header) => header.split(';')[0]!)
    .find((pair) => pair.startsWith('qc.session_token='));
  if (!response.ok || !session)
    throw new Error(`sign-in of ${meta.monitorAccount}: ${response.status}`);
  cookie = session;
}

let lastSample: ServerSample | undefined;
let signInProblem = '';

async function readServer(): Promise<void> {
  if (!meta.monitorAccount) return;
  const t = Date.now();
  let sample: ServerSample;
  try {
    if (!cookie) await signIn();
    const started = performance.now();
    const response = await fetch(`${BASE_URL}/insights/summary`, {
      headers: { Origin: ORIGIN, Cookie: cookie! },
      signal: AbortSignal.timeout(8000),
    });
    const answerMs = Math.round(performance.now() - started);
    if (response.status === 401) {
      cookie = undefined; // signed in elsewhere: sign in again next time
      return;
    }
    if (!response.ok) throw new Error(`/insights/summary answered ${response.status}`);
    sample = serverSample(t, answerMs, await response.json());
    signInProblem = '';
  } catch (error) {
    const text = (error as Error).message;
    if (text.startsWith('sign-in')) {
      if (text !== signInProblem)
        addEvent({ t, level: 'warning', text: `Server numbers: ${text}` });
      signInProblem = text;
      return;
    }
    sample = { t, answerMs: null, ok: false };
  }
  for (const event of serverEvents(lastSample, sample)) addEvent(event);
  lastSample = sample;
  serverSamples.push(sample);
  broadcast('server', sample);
}

void readServer();
const serverTimer = setInterval(() => void readServer(), SERVER_EVERY_MS);

// ── This computer's CPU ────────────────────────────────────────────────────────

function coreTimes() {
  let busy = 0;
  let total = 0;
  for (const { times } of os.cpus()) {
    const all = times.user + times.nice + times.sys + times.idle + times.irq;
    total += all;
    busy += all - times.idle;
  }
  return { busy, total };
}

let previousCores = coreTimes();
const localTimer = setInterval(() => {
  const now = coreTimes();
  const total = now.total - previousCores.total;
  const cpu = total > 0 ? Math.round(((now.busy - previousCores.busy) / total) * 1000) / 10 : null;
  previousCores = now;
  const sample = { t: Date.now(), cpu };
  localSamples.push(sample);
  broadcast('local', sample);
  if (cpu !== null && cpu >= 90) {
    const recent = events.at(-1);
    if (!recent?.text.startsWith('This computer')) {
      addEvent({
        t: sample.t,
        level: 'warning',
        text: `This computer (k6) is at ${cpu} % CPU: results may be slower than the server`,
      });
    }
  }
}, 5000);

// ── The saved page ───────────────────────────────────────────────────────────

function saveFinalPage(): void {
  const page = readFileSync(PAGE, 'utf8');
  // </script> inside the data would end the script early.
  const data = JSON.stringify(snapshot()).replace(/</g, '\\u003c');
  const saved = page.replace('<!--SNAPSHOT-->', `<script>window.__SNAPSHOT__ = ${data};</script>`);
  mkdirSync(RESULTS, { recursive: true });
  const started = new Date(meta.startedAt);
  const two = (n: number) => String(n).padStart(2, '0');
  // This computer's time, as on the page.
  const stamp = `${started.getFullYear()}-${two(started.getMonth() + 1)}-${two(started.getDate())}-${two(started.getHours())}${two(started.getMinutes())}`;
  const file = new URL(`live-dashboard-${meta.scenario}-${meta.profile}-${stamp}.html`, RESULTS);
  writeFileSync(file, saved);
  console.log(`Saved the dashboard: ${file.pathname.replace(/^\/([A-Za-z]:)/, '$1')}`);
}

process.on('SIGINT', () => {
  if (k6 && k6.exitCode === null) {
    console.log('\nStopping k6 (Ctrl+C again to quit at once)…');
    k6.kill('SIGINT');
    process.once('SIGINT', () => process.exit(130));
    return;
  }
  clearInterval(pushTimer);
  clearInterval(serverTimer);
  clearInterval(localTimer);
  for (const client of clients) client.end();
  server.close();
  process.exit(meta.exitCode ?? 0);
});
