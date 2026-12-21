/**
 * After `npm run test:coverage`: a summary of the unit tests and their coverage (#118).
 *
 *   reports/summary.md   Markdown: tests passed/failed, coverage totals, the least-covered files.
 *                        CI appends it to the job summary of every pull request.
 *   reports/index.html   A landing page with the same numbers, linking the full reports:
 *                        tests/index.html (every test) and coverage/index.html (every line).
 *                        Published from main to GitHub Pages.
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

const project = read(resolve(ROOT, 'package.json'))?.name ?? 'project';
const tests = read(resolve(REPORTS, 'tests/results.json'));
const coverage = read(resolve(REPORTS, 'coverage/coverage-summary.json'));
const commit = process.env.GITHUB_SHA?.slice(0, 7) ?? '';
const when = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

const METRICS = [
  ['statements', 'Statements'],
  ['branches', 'Branches'],
  ['functions', 'Functions'],
  ['lines', 'Lines'],
];

const pct = (n) => `${Number(n).toFixed(1)}%`;

const counts = tests && {
  total: tests.numTotalTests ?? 0,
  passed: tests.numPassedTests ?? 0,
  failed: tests.numFailedTests ?? 0,
  skipped: (tests.numPendingTests ?? 0) + (tests.numTodoTests ?? 0),
  files: tests.testResults?.length ?? 0,
  failedTests: (tests.testResults ?? []).flatMap((file) =>
    (file.assertionResults ?? [])
      .filter((t) => t.status === 'failed')
      .map((t) => `${relative(ROOT, file.name).replaceAll('\\', '/')} › ${t.fullName ?? t.title}`),
  ),
};

/** Files with uncovered lines, most uncovered first. */
const weakest = coverage
  ? Object.entries(coverage)
      .filter(([file]) => file !== 'total')
      .map(([file, m]) => ({
        file: relative(ROOT, file).replaceAll('\\', '/'),
        missed: m.lines.total - m.lines.covered,
        lines: m.lines.pct,
        branches: m.branches.pct,
      }))
      .filter((f) => f.missed > 0)
      .sort((a, b) => b.missed - a.missed)
      .slice(0, 10)
  : [];

// ── Markdown (job summary) ──────────────────────────────────────────────────
const md = [];
const icon = !counts ? '⚠️' : counts.failed > 0 ? '❌' : '✅';
md.push(
  `### ${icon} Unit tests: ${
    counts
      ? `${counts.passed} passed, ${counts.failed} failed, ${counts.skipped} skipped (${counts.files} files)`
      : 'no results'
  }`,
  '',
);
for (const name of counts?.failedTests ?? []) md.push(`- **Failed:** ${name}`);
if (counts?.failedTests.length) md.push('');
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
      md.push(`| \`${f.file}\` | ${pct(f.lines)} | ${pct(f.branches)} | ${f.missed} |`);
    md.push('', '</details>');
  }
  md.push('', 'Full reports: the `test-reports` artifact of this run (open `index.html`).');
}

// ── HTML landing page (GitHub Pages) ────────────────────────────────────────
const esc = (s) =>
  String(s).replace(
    /[&<>"]/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c],
  );
const bar = (value) => {
  const tone = value >= 90 ? '#16a34a' : value >= 75 ? '#d97706' : '#dc2626';
  return `<div class="bar" role="img" aria-label="${pct(value)}"><span style="width:${Math.min(100, value)}%;background:${tone}"></span></div>`;
};
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(project)} — unit tests and coverage</title>
<style>
body{font:15px/1.5 system-ui,sans-serif;max-width:820px;margin:2rem auto;padding:0 1rem;color:#1c1917;background:#fafaf9}
h1{font-size:1.5rem;margin:0 0 .25rem}.muted{color:#57534e}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:.75rem;margin:1.25rem 0}
.card{background:#fff;border:1px solid #e7e5e4;border-radius:10px;padding:.9rem}
.card b{display:block;font-size:1.6rem}.bar{height:8px;background:#e7e5e4;border-radius:4px;overflow:hidden;margin-top:.4rem}
.bar span{display:block;height:100%}a.btn{display:inline-block;margin:.25rem .5rem .25rem 0;padding:.55rem .9rem;border-radius:8px;background:#b45309;color:#fff;text-decoration:none;font-weight:600}
table{border-collapse:collapse;width:100%;background:#fff;margin-top:.5rem}td,th{border-bottom:1px solid #e7e5e4;padding:.35rem .5rem;text-align:left}td.n,th.n{text-align:right}
.fail{color:#b91c1c}
</style></head><body>
<h1>${esc(project)}: unit tests and coverage</h1>
<p class="muted">${esc(when)}${commit ? ` · commit ${esc(commit)}` : ''}</p>
<p><a class="btn" href="tests/index.html">Test report</a><a class="btn" href="coverage/index.html">Coverage report</a></p>
${
  counts
    ? `<div class="cards">
<div class="card">Tests<b>${counts.total}</b><span class="muted">${counts.files} files</span></div>
<div class="card">Passed<b>${counts.passed}</b></div>
<div class="card${counts.failed ? ' fail' : ''}">Failed<b>${counts.failed}</b></div>
<div class="card">Skipped<b>${counts.skipped}</b></div></div>`
    : '<p>No test results.</p>'
}
${counts?.failedTests.length ? `<h2 class="fail">Failed</h2><ul>${counts.failedTests.map((t) => `<li>${esc(t)}</li>`).join('')}</ul>` : ''}
${
  coverage
    ? `<h2>Coverage</h2><div class="cards">${METRICS.map(([k, label]) => `<div class="card">${label}<b>${pct(coverage.total[k].pct)}</b><span class="muted">${coverage.total[k].covered} / ${coverage.total[k].total}</span>${bar(coverage.total[k].pct)}</div>`).join('')}</div>
${weakest.length ? `<h2>Least-covered files</h2><table><thead><tr><th>File</th><th class="n">Lines</th><th class="n">Branches</th><th class="n">Uncovered lines</th></tr></thead><tbody>${weakest.map((f) => `<tr><td>${esc(f.file)}</td><td class="n">${pct(f.lines)}</td><td class="n">${pct(f.branches)}</td><td class="n">${f.missed}</td></tr>`).join('')}</tbody></table>` : ''}`
    : '<p>No coverage data.</p>'
}
</body></html>
`;

mkdirSync(REPORTS, { recursive: true });
writeFileSync(resolve(REPORTS, 'summary.md'), md.join('\n') + '\n');
writeFileSync(resolve(REPORTS, 'index.html'), html);
// A command-line script: the summary goes to the terminal (the app's logger is for the server).
// eslint-disable-next-line no-console
console.log(md.join('\n'));
