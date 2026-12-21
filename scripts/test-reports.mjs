/**
 * After `npm run test:coverage`: a summary of the unit tests and their coverage (#118, #121).
 *
 *   reports/summary.md   Markdown: tests passed/failed, coverage totals, the least-covered files.
 *                        CI appends it to the job summary of every pull request.
 *   reports/index.html   The report's home page: status, test counts, coverage rings, coverage
 *                        by folder, failed and slowest tests, least-covered files, and links to
 *                        the full reports (tests/index.html, coverage/index.html). Published from
 *                        main to GitHub Pages. Light and dark, phone to desktop, no external files.
 *
 * Reads reports/tests/results.json (Jest-style JSON, which Vitest also writes) and
 * reports/coverage/coverage-summary.json (istanbul). No dependencies. The same script is used in
 * the backend repository.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';

const ROOT = process.cwd();
const REPORTS = resolve(ROOT, 'reports');
const read = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : undefined);

const pkg = read(resolve(ROOT, 'package.json')) ?? {};
const project = String(pkg.name ?? 'project')
  .split(/[-_]/)
  .map((word) => (word === 'quickchess' ? 'QuickChess' : word[0]?.toUpperCase() + word.slice(1)))
  .join(' ');
const tests = read(resolve(REPORTS, 'tests/results.json'));
const coverage = read(resolve(REPORTS, 'coverage/coverage-summary.json'));

// Where this run happened (GitHub Actions sets these; locally they are missing).
const server = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
const repository = process.env.GITHUB_REPOSITORY;
const commit = process.env.GITHUB_SHA;
const runUrl =
  repository && process.env.GITHUB_RUN_ID
    ? `${server}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`
    : undefined;
const generatedAt = new Date();

const METRICS = [
  ['statements', 'Statements'],
  ['branches', 'Branches'],
  ['functions', 'Functions'],
  ['lines', 'Lines'],
];

const pct = (n, digits = 1) => `${Number(n).toFixed(digits)}%`;
const plural = (n, word) => `${n.toLocaleString('en')} ${word}${n === 1 ? '' : 's'}`;
const seconds = (ms) =>
  ms >= 1000 ? `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)} s` : `${Math.round(ms)} ms`;
const file = (path) => relative(ROOT, path).replaceAll('\\', '/');

// ── Test results ────────────────────────────────────────────────────────────

const allTests = (tests?.testResults ?? []).flatMap((suite) =>
  (suite.assertionResults ?? []).map((test) => ({
    file: file(suite.name),
    name: test.fullName ?? test.title,
    status: test.status,
    duration: test.duration ?? 0,
    error: (test.failureMessages ?? [])
      .join('\n')
      .replace(new RegExp(`${String.fromCharCode(27)}\\[\\d+m`, 'g'), '')
      .split('\n')
      .find((line) => line.trim()),
  })),
);

const counts = tests && {
  total: tests.numTotalTests ?? allTests.length,
  passed: tests.numPassedTests ?? 0,
  failed: tests.numFailedTests ?? 0,
  skipped: (tests.numPendingTests ?? 0) + (tests.numTodoTests ?? 0),
  files: tests.testResults?.length ?? 0,
  duration:
    tests.startTime && tests.testResults?.length
      ? Math.max(...tests.testResults.map((s) => s.endTime ?? 0)) - tests.startTime
      : allTests.reduce((sum, t) => sum + t.duration, 0),
};
const failedTests = allTests.filter((t) => t.status === 'failed');
const slowest = [...allTests].sort((a, b) => b.duration - a.duration).slice(0, 8);
const passing = counts && counts.failed === 0 && counts.total > 0;

// ── Coverage ────────────────────────────────────────────────────────────────

const files = coverage
  ? Object.entries(coverage)
      .filter(([path]) => path !== 'total')
      .map(([path, m]) => ({ file: file(path), ...m }))
  : [];

/** Coverage per folder: the first two folders under src/ ("src/features/insights"). */
const folders = (() => {
  const groups = new Map();
  for (const f of files) {
    const parts = f.file.split('/');
    const key = parts.slice(0, Math.min(parts.length - 1, 3)).join('/') || '.';
    const group = groups.get(key) ?? {
      folder: key,
      files: 0,
      lines: [0, 0],
      branches: [0, 0],
      functions: [0, 0],
    };
    group.files++;
    for (const metric of ['lines', 'branches', 'functions']) {
      group[metric][0] += f[metric].covered;
      group[metric][1] += f[metric].total;
    }
    groups.set(key, group);
  }
  const share = ([covered, total]) => (total === 0 ? 100 : (covered / total) * 100);
  return [...groups.values()]
    .map((g) => ({
      ...g,
      linesPct: share(g.lines),
      branchesPct: share(g.branches),
      functionsPct: share(g.functions),
    }))
    .sort((a, b) => a.linesPct - b.linesPct || a.folder.localeCompare(b.folder));
})();

const weakest = files
  .map((f) => ({ ...f, missed: f.lines.total - f.lines.covered }))
  .filter((f) => f.missed > 0 || f.branches.pct < 100)
  .sort((a, b) => b.missed - a.missed || a.branches.pct - b.branches.pct)
  .slice(0, 12);
const fullyCovered = files.filter((f) => f.lines.pct === 100 && f.branches.pct === 100).length;

// ── Markdown (the job summary of a pull request) ────────────────────────────

const md = [];
md.push(
  `### ${!counts ? '⚠️' : passing ? '✅' : '❌'} Unit tests: ${
    counts
      ? `${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped (${counts.files} files, ${seconds(counts.duration)})`
      : 'no results'
  }`,
  '',
);
for (const t of failedTests)
  md.push(`- **Failed:** \`${t.file}\` › ${t.name}${t.error ? ` — ${t.error.slice(0, 160)}` : ''}`);
if (failedTests.length) md.push('');
if (coverage) {
  md.push('| Coverage | % | Covered / total |', '| --- | ---: | ---: |');
  for (const [key, label] of METRICS) {
    const m = coverage.total[key];
    md.push(`| ${label} | ${pct(m.pct)} | ${m.covered} / ${m.total} |`);
  }
  if (weakest.length) {
    md.push('', '<details><summary>Least-covered files</summary>', '');
    md.push('| File | Lines | Branches | Uncovered lines |', '| --- | ---: | ---: | ---: |');
    for (const f of weakest)
      md.push(`| \`${f.file}\` | ${pct(f.lines.pct)} | ${pct(f.branches.pct)} | ${f.missed} |`);
    md.push('', '</details>');
  }
  md.push('', 'Full reports: the `test-reports` artifact of this run (open `index.html`).');
}

// ── HTML (GitHub Pages) ─────────────────────────────────────────────────────

const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

/** good ≥ 90, fair ≥ 75, low below: the word is always shown next to the colour. */
const tone = (value) => (value >= 90 ? 'good' : value >= 75 ? 'fair' : 'low');
const TONE_WORD = { good: 'Good', fair: 'Fair', low: 'Low' };

function ring(value, label) {
  const r = 30;
  const length = 2 * Math.PI * r;
  const filled = (Math.min(100, Math.max(0, value)) / 100) * length;
  return `<svg class="ring ${tone(value)}" viewBox="0 0 76 76" role="img" aria-label="${esc(label)}: ${pct(value)}">
    <circle cx="38" cy="38" r="${r}" class="track"/>
    <circle cx="38" cy="38" r="${r}" class="fill" stroke-dasharray="${filled.toFixed(2)} ${length.toFixed(2)}" transform="rotate(-90 38 38)"/>
    <text x="38" y="43" text-anchor="middle">${Math.floor(value)}<tspan>%</tspan></text>
  </svg>`;
}

const bar = (value) =>
  `<span class="bar ${tone(value)}" aria-hidden="true"><span style="width:${Math.min(100, value).toFixed(1)}%"></span></span>`;

const statusText = !counts
  ? 'No results'
  : passing
    ? 'All tests passing'
    : `${plural(counts.failed, 'test')} failing`;
const statusClass = !counts ? 'unknown' : passing ? 'pass' : 'fail';

const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(project)} · Unit tests and coverage</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="${passing ? '#15803d' : '#b91c1c'}"/><path d="M9 16.5l4.5 4.5L23 11.5" stroke="#fff" stroke-width="3.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
)}">
<style>
:root{--bg:#f7f6f4;--panel:#fff;--sunken:#f1efec;--line:#e7e4df;--ink:#1c1917;--muted:#57534e;--subtle:#78716c;--accent:#b45309;--accent-ink:#fff;
--good:#15803d;--good-bg:#dcfce7;--fair:#b45309;--fair-bg:#fef3c7;--low:#b91c1c;--low-bg:#fee2e2;--track:#e7e4df;--shadow:0 1px 2px rgb(0 0 0/.04),0 8px 24px -12px rgb(0 0 0/.12)}
@media (prefers-color-scheme:dark){:root{--bg:#0f0d0c;--panel:#1a1715;--sunken:#14110f;--line:#2e2925;--ink:#f5f5f4;--muted:#d6d3d1;--subtle:#a8a29e;--accent:#f59e0b;--accent-ink:#1c1917;
--good:#4ade80;--good-bg:#052e16;--fair:#fbbf24;--fair-bg:#3a2706;--low:#f87171;--low-bg:#3b0a0a;--track:#2e2925;--shadow:0 1px 2px rgb(0 0 0/.3),0 12px 32px -16px rgb(0 0 0/.6)}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
a{color:inherit}
.wrap{max-width:1120px;margin:0 auto;padding:28px 20px 64px}
header.top{display:flex;flex-wrap:wrap;gap:16px;align-items:center;justify-content:space-between;margin-bottom:24px}
.brand{display:flex;align-items:center;gap:12px}
.logo{width:40px;height:40px;border-radius:11px;background:linear-gradient(135deg,#f59e0b,#b45309);display:grid;place-items:center;color:#fff;font-weight:800;font-size:20px;box-shadow:var(--shadow)}
.brand h1{font-size:20px;margin:0;letter-spacing:-.01em}
.brand p{margin:0;color:var(--subtle);font-size:13px}
.meta{display:flex;flex-wrap:wrap;gap:8px;font-size:13px;color:var(--subtle)}
.chip{border:1px solid var(--line);background:var(--panel);border-radius:999px;padding:4px 10px;text-decoration:none;white-space:nowrap}
a.chip:hover{border-color:var(--accent)}
code{font:12.5px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.hero{display:grid;grid-template-columns:1.2fr 2fr;gap:16px;margin-bottom:16px}
@media (max-width:860px){.hero{grid-template-columns:1fr}}
.card{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:20px;box-shadow:var(--shadow)}
.status{display:flex;flex-direction:column;justify-content:space-between;gap:18px}
.status .badge{display:inline-flex;align-items:center;gap:8px;font-weight:700;font-size:13px;border-radius:999px;padding:6px 12px;width:fit-content}
.status.pass .badge{background:var(--good-bg);color:var(--good)}.status.fail .badge{background:var(--low-bg);color:var(--low)}.status.unknown .badge{background:var(--sunken);color:var(--muted)}
.status .big{font-size:40px;font-weight:800;letter-spacing:-.02em;line-height:1.05}
.status .big small{display:block;font-size:14px;font-weight:500;color:var(--subtle);letter-spacing:0;margin-top:6px}
.counts{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.counts div{background:var(--sunken);border-radius:10px;padding:10px 12px}
.counts b{display:block;font-size:20px}.counts span{font-size:12px;color:var(--subtle)}
.counts .bad b{color:var(--low)}
.rings{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
@media (max-width:560px){.rings,.counts{grid-template-columns:repeat(2,1fr)}}
.metric{display:flex;flex-direction:column;align-items:center;gap:6px;text-align:center}
.ring{width:96px;height:96px}
.ring .track{fill:none;stroke:var(--track);stroke-width:8}
.ring .fill{fill:none;stroke-width:8;stroke-linecap:round;stroke:var(--accent)}
.ring.good .fill{stroke:var(--good)}.ring.fair .fill{stroke:var(--fair)}.ring.low .fill{stroke:var(--low)}
.ring text{font-size:19px;font-weight:800;fill:var(--ink)}.ring tspan{font-size:11px;font-weight:600;fill:var(--subtle)}
.metric b{font-size:14px}.metric span{font-size:12px;color:var(--subtle)}
.pill{font-size:11px;font-weight:700;border-radius:999px;padding:2px 8px}
.pill.good{background:var(--good-bg);color:var(--good)}.pill.fair{background:var(--fair-bg);color:var(--fair)}.pill.low{background:var(--low-bg);color:var(--low)}
.actions{display:flex;flex-wrap:wrap;gap:10px;margin:20px 0 28px}
.btn{display:inline-flex;align-items:center;gap:8px;text-decoration:none;font-weight:650;border-radius:10px;padding:10px 16px;border:1px solid var(--line);background:var(--panel)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-ink)}
.btn:hover{filter:brightness(1.05)}.btn:focus-visible,.chip:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
h2{font-size:16px;margin:32px 0 12px;display:flex;align-items:baseline;gap:10px}
h2 small{font-size:13px;font-weight:500;color:var(--subtle)}
.table{overflow-x:auto;padding:0}
table{width:100%;border-collapse:collapse;font-size:13.5px}
th{text-align:left;font-weight:600;color:var(--subtle);font-size:12px;text-transform:uppercase;letter-spacing:.04em;padding:10px 16px;border-bottom:1px solid var(--line);background:var(--sunken)}
td{padding:9px 16px;border-bottom:1px solid var(--line);vertical-align:middle}
tr:last-child td{border-bottom:0}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
td.cell{min-width:170px}
.cellv{display:flex;align-items:center;gap:10px;justify-content:flex-end}
.bar{display:inline-block;width:90px;height:6px;border-radius:999px;background:var(--track);overflow:hidden;flex:none}
.bar span{display:block;height:100%;border-radius:999px}
.bar.good span{background:var(--good)}.bar.fair span{background:var(--fair)}.bar.low span{background:var(--low)}
.fail-list{list-style:none;margin:0;padding:0}
.fail-list li{padding:12px 16px;border-bottom:1px solid var(--line)}.fail-list li:last-child{border:0}
.fail-list b{color:var(--low)}.fail-list code{display:block;color:var(--subtle);margin-top:4px;white-space:pre-wrap}
.grid2{display:grid;grid-template-columns:1fr 1fr;gap:16px}
.grid2>section{min-width:0}
@media (max-width:860px){.grid2{grid-template-columns:1fr}}
.empty{color:var(--subtle);padding:16px}
footer{margin-top:40px;color:var(--subtle);font-size:12.5px;text-align:center}
</style>
</head>
<body>
<div class="wrap">
  <header class="top">
    <div class="brand">
      <div class="logo" aria-hidden="true">Q</div>
      <div><h1>${esc(project)}</h1><p>Unit tests and coverage · the latest run of <code>main</code></p></div>
    </div>
    <nav class="meta" aria-label="This run">
      <span class="chip" title="${esc(generatedAt.toISOString())}">${esc(generatedAt.toUTCString().replace(' GMT', ' UTC'))}</span>
      ${commit && repository ? `<a class="chip" href="${esc(`${server}/${repository}/commit/${commit}`)}">Commit <code>${esc(commit.slice(0, 7))}</code></a>` : ''}
      ${runUrl ? `<a class="chip" href="${esc(runUrl)}">CI run</a>` : ''}
      ${repository ? `<a class="chip" href="${esc(`${server}/${repository}`)}">Repository</a>` : ''}
    </nav>
  </header>

  <section class="hero" aria-label="Summary">
    <div class="card status ${statusClass}">
      <div>
        <span class="badge">${passing ? '✓' : counts ? '✕' : '–'} ${esc(statusText)}</span>
      </div>
      <div class="big">${counts ? counts.passed.toLocaleString('en') : '–'}<small>of ${counts ? plural(counts.total, 'test') : '0 tests'} passed in ${counts ? plural(counts.files, 'file') : '0 files'} · ${counts ? seconds(counts.duration) : '–'}</small></div>
      <div class="counts">
        <div><b>${counts?.total ?? 0}</b><span>Tests</span></div>
        <div><b>${counts?.passed ?? 0}</b><span>Passed</span></div>
        <div class="${counts?.failed ? 'bad' : ''}"><b>${counts?.failed ?? 0}</b><span>Failed</span></div>
        <div><b>${counts?.skipped ?? 0}</b><span>Skipped</span></div>
      </div>
    </div>
    <div class="card">
      ${
        coverage
          ? `<div class="rings">${METRICS.map(([key, label]) => {
              const m = coverage.total[key];
              return `<div class="metric">${ring(m.pct, label)}<b>${label}</b><span>${m.covered.toLocaleString('en')} / ${m.total.toLocaleString('en')}</span><span class="pill ${tone(m.pct)}">${TONE_WORD[tone(m.pct)]}</span></div>`;
            }).join('')}</div>`
          : '<p class="empty">No coverage data in this run.</p>'
      }
    </div>
  </section>

  <div class="actions">
    <a class="btn primary" href="tests/index.html">Open the test report →</a>
    <a class="btn" href="coverage/index.html">Open the coverage report →</a>
  </div>

  ${
    failedTests.length
      ? `<h2>Failed tests <small>${failedTests.length}</small></h2>
  <div class="card table"><ul class="fail-list">${failedTests
    .map(
      (t) =>
        `<li><b>✕</b> ${esc(t.name)}<code>${esc(t.file)}${t.error ? `\n${esc(t.error)}` : ''}</code></li>`,
    )
    .join('')}</ul></div>`
      : ''
  }

  ${
    coverage
      ? `<h2>Coverage by folder <small>${plural(files.length, 'file')} · ${plural(fullyCovered, 'file')} fully covered</small></h2>
  <div class="card table"><table>
    <thead><tr><th>Folder</th><th class="n">Files</th><th class="n">Lines</th><th class="n">Branches</th><th class="n">Functions</th></tr></thead>
    <tbody>${folders
      .map(
        (g) =>
          `<tr><td><code>${esc(g.folder)}</code></td><td class="n">${g.files}</td>${[
            'linesPct',
            'branchesPct',
            'functionsPct',
          ]
            .map(
              (k) => `<td class="n cell"><span class="cellv">${pct(g[k])}${bar(g[k])}</span></td>`,
            )
            .join('')}</tr>`,
      )
      .join('')}</tbody>
  </table></div>`
      : ''
  }

  <div class="grid2">
    <section>
      <h2>Least-covered files <small>most uncovered lines first</small></h2>
      <div class="card table">${
        weakest.length
          ? `<table><thead><tr><th>File</th><th class="n">Lines</th><th class="n">Branches</th><th class="n">Missed</th></tr></thead><tbody>${weakest
              .map(
                (f) =>
                  `<tr><td><a href="coverage/${esc(f.file)}.html"><code>${esc(f.file)}</code></a></td><td class="n">${pct(f.lines.pct)}</td><td class="n">${pct(f.branches.pct)}</td><td class="n">${f.missed}</td></tr>`,
              )
              .join('')}</tbody></table>`
          : '<p class="empty">Every file is fully covered.</p>'
      }</div>
    </section>
    <section>
      <h2>Slowest tests <small>top ${slowest.length}</small></h2>
      <div class="card table">${
        slowest.length
          ? `<table><thead><tr><th>Test</th><th class="n">Time</th></tr></thead><tbody>${slowest
              .map(
                (t) =>
                  `<tr><td>${esc(t.name)}<br><code style="color:var(--subtle)">${esc(t.file)}</code></td><td class="n">${seconds(t.duration)}</td></tr>`,
              )
              .join('')}</tbody></table>`
          : '<p class="empty">No test timings.</p>'
      }</div>
    </section>
  </div>

  <footer>Good ≥ 90% · Fair ≥ 75% · Low below. Coverage is reported, never a gate: a pull request fails only when a test fails.</footer>
</div>
</body>
</html>
`;

mkdirSync(REPORTS, { recursive: true });
writeFileSync(resolve(REPORTS, 'summary.md'), md.join('\n') + '\n');
writeFileSync(resolve(REPORTS, 'index.html'), html);
// A command-line script: the summary goes to the terminal.
// eslint-disable-next-line no-console
console.log(md.join('\n'));
