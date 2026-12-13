/** The dashboard page: loads the logs and shows them. */
import { ApiError, getJson, postJson } from './api.js';
import { drawActivity, drawResponseTime } from './charts.js';
import { element, formatCount, formatDuration, svgElement, table } from './dom.js';

const REFRESH_MS = 10_000;
const PAGE_SIZE = 50;
const MAX_LIMIT = 200; // the most entries the backend returns at once

const byId = (id) => document.getElementById(id);
const filtersForm = byId('filters');

let entries = []; // the log entries in the list
const openEntries = new Set(); // ids of the ones showing their details
let latestLoad = 0; // to ignore answers that arrive after a newer request
let refreshTimer;

// ── Loading ──────────────────────────────────────────────────────────────────

function currentFilters() {
  const { range, level, service, search } = Object.fromEntries(new FormData(filtersForm));
  const utcOffset = -new Date().getTimezoneOffset();
  return { range, level, service, search: search.trim(), utcOffset };
}

/** keepList: a refresh, show as many entries as now. Otherwise the list starts again. */
async function load({ keepList = false } = {}) {
  const thisLoad = ++latestLoad;
  const filters = currentFilters();
  const limit = keepList ? Math.min(MAX_LIMIT, Math.max(PAGE_SIZE, entries.length)) : PAGE_SIZE;
  byId('clear').hidden = !filters.level && !filters.service && !filters.search;
  byId('content').classList.add('loading');
  try {
    const [now, summary, list] = await Promise.all([
      getJson('/admin/live', {}),
      getJson('/admin/logs/summary', filters),
      getJson('/admin/logs', { ...filters, limit }),
    ]);
    if (thisLoad !== latestLoad) return;

    showPage('dashboard');
    byId('problem').hidden = true;
    showNow(now);
    showSummary(summary, filters);
    if (!keepList) openEntries.clear();
    entries = list.entries;
    showEntries(list.hasMore);
    byId('updated').textContent = `Updated ${new Date().toLocaleTimeString('en-GB')}`;
  } catch (error) {
    if (thisLoad === latestLoad) showError(error);
  } finally {
    if (thisLoad === latestLoad) byId('content').classList.remove('loading');
  }
}

async function loadOlder() {
  const thisLoad = latestLoad;
  byId('more').disabled = true;
  try {
    const before = entries.at(-1).id;
    const list = await getJson('/admin/logs', { ...currentFilters(), before, limit: PAGE_SIZE });
    if (thisLoad !== latestLoad) return; // reloaded meanwhile, e.g. with other filters
    entries.push(...list.entries);
    showEntries(list.hasMore);
  } catch (error) {
    showError(error);
  } finally {
    byId('more').disabled = false;
  }
}

function showError(error) {
  if (error instanceof ApiError && error.status === 401) return showLogin();
  showPage('dashboard');
  byId('problem').textContent = `Something went wrong: ${error.message}`;
  byId('problem').hidden = false;
}

function showPage(page) {
  byId('loading').hidden = true;
  byId('login').hidden = page !== 'login';
  byId('dashboard').hidden = page !== 'dashboard';
}

// ── Right now: games and players in the server's memory ──────────────────────

function showNow({ serverStartedAt, games, playersInGames }) {
  const tile = (label, value, detail) =>
    element(
      'div',
      { class: 'card tile' },
      element('div', { class: 'muted' }, label),
      element('div', { class: 'value' }, formatCount(value)),
      detail && element('div', { class: 'delta muted' }, detail),
    );
  // What MAX_LIVE_GAMES counts: every game in memory, finished ones in their rematch window too.
  const liveGames = games.waiting + games.active + games.inRematchWindow;
  byId('now-tiles').replaceChildren(
    tile('Live games', liveGames, `of ${formatCount(games.maxLiveGames)} allowed`),
    tile('Games being played', games.active),
    tile('Waiting for an opponent', games.waiting),
    tile(
      'Players with a game open',
      playersInGames.players,
      `${formatCount(playersInGames.connections)} connections`,
    ),
    tile('Games started', games.startedSinceServerStart, 'Since the server started'),
    tile('Games finished', games.finishedSinceServerStart, 'Since the server started'),
  );
  byId('uptime').textContent = `· server running since ${formatTime(serverStartedAt)}`;
}

// ── Numbers, charts and panels ───────────────────────────────────────────────

function showSummary(summary, filters) {
  const { totals, previousTotals, timeline, bucketSeconds } = summary;

  const tile = (label, field, format, { upIsBad = false } = {}) =>
    element(
      'div',
      { class: 'card tile' },
      element('div', { class: 'muted' }, label),
      element('div', { class: 'value' }, format(totals[field])),
      comparison(totals[field], previousTotals[field], upIsBad, filters.range),
    );
  byId('tiles').replaceChildren(
    tile('Log entries', 'entries', formatCount),
    tile('Errors', 'errors', formatCount, { upIsBad: true }),
    tile('Warnings', 'warnings', formatCount, { upIsBad: true }),
    tile('Requests', 'requests', formatCount),
    tile('95% of requests under', 'p95', formatDuration, { upIsBad: true }),
    tile('Players', 'players', formatCount),
  );

  drawActivity(byId('activity'), timeline, bucketSeconds);
  drawResponseTime(byId('response-time'), timeline, bucketSeconds);
  showProblems(summary.problems);
  showEndpoints(summary.endpoints);
  showServices(summary.services, filters.service);
}

/** "▲ 20% vs previous 24 hours" */
function comparison(now, before, upIsBad, range) {
  const period = { '1h': 'hour', '24h': '24 hours', '7d': '7 days', '30d': '30 days' }[range];
  if (!before || now === null) return undefined; // nothing to compare with
  const percent = Math.round(((now - before) / before) * 100);
  const change =
    percent === 0 ? 'Same as' : `${percent > 0 ? '▲' : '▼'} ${formatCount(Math.abs(percent))}% vs`;
  const color = upIsBad && percent > 0 ? 'error-text' : 'muted';
  return element('div', { class: `delta ${color}` }, `${change} previous ${period}`);
}

function showPanel(id, emptyText, columns, rows) {
  const content =
    rows.length > 0
      ? element('div', { class: 'scroll' }, table(columns, rows))
      : element('p', { class: 'muted empty' }, emptyText);
  byId(id).replaceChildren(content);
}

function showProblems(problems) {
  const findIt = ({ level, service, message, code }) =>
    setFilters({ level: filterLevel(level), service, search: code ?? message });
  const columns = [
    { title: 'Level', cell: ({ level }) => levelLabel(level) },
    { title: 'What', cell: (row) => rowButton(row.code ?? row.message, () => findIt(row)) },
    { title: 'Last', cell: ({ lastTime }) => formatTime(lastTime) },
    { title: 'Count', number: true, cell: ({ total }) => formatCount(total) },
  ];
  showPanel('problems', 'No errors or warnings.', columns, problems);
}

function showEndpoints(endpoints) {
  const columns = [
    { title: 'Endpoint', cell: ({ method, endpoint }) => `${method} ${endpoint}` },
    { title: 'Requests', number: true, cell: ({ total }) => formatCount(total) },
    { title: 'Failed', number: true, cell: ({ failed }) => formatCount(failed) },
    { title: '95% under', number: true, cell: ({ p95 }) => formatDuration(p95) },
  ];
  showPanel('endpoints', 'No requests.', columns, endpoints);
}

function showServices(services, selected) {
  const toggle = (service) => setFilters({ service: service === selected ? '' : service });
  const columns = [
    {
      title: 'Service',
      cell: ({ service }) => rowButton(service, () => toggle(service), service === selected),
    },
    { title: 'Entries', number: true, cell: ({ total }) => formatCount(total) },
    {
      title: 'Problems',
      number: true,
      cell: ({ errors, warnings }) => formatCount(errors + warnings),
    },
  ];
  showPanel('services', 'No log entries.', columns, services);

  // The services to choose from (with the selected one, even if it has no entries now).
  const names = new Set(services.map(({ service }) => service));
  if (selected) names.add(selected);
  const select = filtersForm.elements.service;
  select.replaceChildren(
    element('option', { value: '' }, 'All services'),
    ...[...names].sort().map((name) => element('option', { value: name }, name)),
  );
  select.value = selected;
}

/** A button that looks like text. `pressed` only for one that switches something on and off. */
function rowButton(text, onClick, pressed) {
  return element(
    'button',
    {
      type: 'button',
      class: 'row-button',
      click: onClick,
      'aria-pressed': pressed === undefined ? undefined : String(pressed),
    },
    text,
  );
}

/** The level filter has no 'fatal': it belongs to 'error'. */
const filterLevel = (level) => (level === 'fatal' ? 'error' : level);

/** An icon and the name: color alone would not be enough. */
function levelLabel(level) {
  const names = { info: 'Info', warn: 'Warning', error: 'Error', fatal: 'Fatal' };
  const icons = {
    info: ['blue', 'M6 2a4 4 0 1 0 .01 0z'], // circle
    warn: ['warn', 'M6 1 11.5 11H.5z'], // triangle
    error: ['error', 'M6 .5 11.5 6 6 11.5.5 6z'], // diamond
  };
  const [color, d] = icons[filterLevel(level)] ?? icons.info;
  const icon = svgElement(
    'svg',
    { width: 12, height: 12, viewBox: '0 0 12 12', 'aria-hidden': 'true' },
    svgElement('path', { class: `fill-${color}`, d }),
  );
  return element('span', { class: 'level' }, icon, names[level] ?? level);
}

// ── The list of entries ──────────────────────────────────────────────────────

function showEntries(hasMore) {
  byId('entries').replaceChildren(...entries.flatMap(entryRows));
  byId('no-entries').hidden = entries.length > 0;
  byId('more').hidden = !hasMore;
}

/** Two table rows: the entry, and its details (shown when the first one is clicked). */
function entryRows({ id, loggedAt: time, details }) {
  const { level, service, message, context, data } = details;
  const [title, extra] = describeEntry(message, data);

  const button = element('button', { type: 'button', class: 'row-button' }, title);
  const row = element(
    'tr',
    { class: 'entry' },
    element('td', {}, element('time', { datetime: time }, formatTime(time))),
    element('td', {}, levelLabel(level)),
    element('td', {}, service),
    element('td', { class: 'message' }, button, extra && element('div', { class: 'extra' }, extra)),
    element('td', {}, context.username ?? '–'),
  );
  const detailsCell = element('td', { colspan: 5 });
  const detailsRow = element('tr', { class: 'details' }, detailsCell);

  function showDetails(isOpen) {
    row.classList.toggle('open', isOpen);
    button.setAttribute('aria-expanded', String(isOpen));
    detailsRow.hidden = !isOpen;
    if (isOpen) {
      const json = JSON.stringify({ id, time, level, service, message, context, data }, null, 2);
      detailsCell.replaceChildren(element('pre', {}, json), entryActions(context));
    }
  }
  showDetails(openEntries.has(id));

  // Also runs when the button in it is clicked.
  row.addEventListener('click', () => {
    const isOpen = !openEntries.delete(id);
    if (isOpen) openEntries.add(id);
    showDetails(isOpen);
  });
  return [row, detailsRow];
}

/** The text of an entry: [title, second line] */
function describeEntry(message, data) {
  if (data.method && data.url) {
    const title = `${data.method} ${data.url}`;
    const status = message === 'request aborted' ? 'aborted' : data.status;
    const facts = [status, data.code, formatDuration(data.durationMs)];
    return [title, facts.filter(Boolean).join(' · ')];
  }
  const facts = Object.entries(data)
    .filter(([, value]) => typeof value !== 'object')
    .map(([name, value]) => `${name}: ${value}`);
  return [message, [data.err?.message, ...facts].filter(Boolean).join(' · ')];
}

/** Buttons to find all entries of the same request, player or game. */
function entryActions({ requestId, userId, gameId }) {
  const findButton = (label, value) =>
    value &&
    element(
      'button',
      { type: 'button', click: () => setFilters({ level: '', service: '', search: value }) },
      label,
    );
  return element(
    'div',
    { class: 'actions' },
    findButton('Show this request', requestId),
    findButton('Show this player', userId),
    findButton('Show this game', gameId),
  );
}

/** "14:05:09" today, "10 Dec 14:05:09" otherwise */
function formatTime(iso) {
  const date = new Date(iso);
  const time = date.toLocaleTimeString('en-GB');
  if (date.toDateString() === new Date().toDateString()) return time;
  return `${date.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
}

// ── Filters and buttons ──────────────────────────────────────────────────────

function setFilters(values) {
  for (const [name, value] of Object.entries(values)) filtersForm.elements[name].value = value;
  void load();
}

let searchTimer;
filtersForm.addEventListener('input', (event) => {
  clearTimeout(searchTimer);
  // While typing, wait for a pause.
  searchTimer = setTimeout(() => void load(), event.target.name === 'search' ? 400 : 0);
});
filtersForm.addEventListener('submit', (event) => event.preventDefault());

byId('clear').addEventListener('click', () => setFilters({ level: '', service: '', search: '' }));
byId('refresh').addEventListener('click', () => void load({ keepList: true }));
byId('more').addEventListener('click', () => void loadOlder());

byId('live').addEventListener('change', (event) => {
  clearInterval(refreshTimer);
  if (!event.target.checked) return;
  void load({ keepList: true });
  refreshTimer = setInterval(() => {
    // Not while the tab is hidden, or while looking at more entries than one answer can hold.
    if (!document.hidden && entries.length <= MAX_LIMIT) void load({ keepList: true });
  }, REFRESH_MS);
});

// ── Login and logout ─────────────────────────────────────────────────────────

function showLogin(errorText = '') {
  latestLoad++; // ignore answers still on their way
  clearInterval(refreshTimer);
  byId('live').checked = false;
  // Don't leave the logs in the page of someone who is logged out.
  entries = [];
  openEntries.clear();
  byId('entries').replaceChildren();
  byId('now-tiles').replaceChildren();
  byId('login-error').textContent = errorText;
  byId('login-error').hidden = errorText === '';
  showPage('login');
  byId('login-form').elements.login.focus();
}

byId('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.target;
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    await postJson('/admin/login', Object.fromEntries(new FormData(form)));
    form.reset();
    await load();
  } catch (error) {
    showLogin(error.message);
  } finally {
    button.disabled = false;
  }
});

byId('logout').addEventListener('click', async () => {
  try {
    await postJson('/admin/logout');
    showLogin();
  } catch (error) {
    showError(error);
  }
});

void load();
