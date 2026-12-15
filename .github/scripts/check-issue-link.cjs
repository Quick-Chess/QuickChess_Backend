/**
 * PR check: the pull request description must link at least one existing issue.
 *
 * Accepted forms (any of them, anywhere in the description):
 *   #13 · Closes #13 · owner/repo#13 · https://github.com/owner/repo/issues/13
 * Each reference is looked up on GitHub: it must exist and be an issue, not a pull request.
 *
 * Used by .github/workflows/pr-checks.yml through actions/github-script.
 */

/** The issue references in a description: [{ owner, repo, number, text }], without duplicates. */
function findIssueRefs(body, current) {
  const refs = new Map();
  const add = (owner, repo, number, text) => {
    const key = `${owner}/${repo}#${number}`.toLowerCase();
    if (!refs.has(key)) refs.set(key, { owner, repo, number: Number(number), text });
  };

  for (const m of body.matchAll(/https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/issues\/(\d+)/g)) {
    add(m[1], m[2], m[3], m[0]);
  }
  // Other URLs (e.g. ".../pull/23#issuecomment-1") must not be read as "#1"-style references.
  const text = body.replace(/https?:\/\/\S+/g, ' ');
  for (const m of text.matchAll(/(?<![\w/])([\w.-]+)\/([\w.-]+)#(\d+)\b/g)) {
    add(m[1], m[2], m[3], m[0]);
  }
  for (const m of text.matchAll(/(?<![\w/#&])#(\d+)\b/g)) {
    add(current.owner, current.repo, m[1], m[0]);
  }
  return [...refs.values()];
}

async function checkIssueLink({ github, context, core }) {
  const body = context.payload.pull_request?.body ?? '';
  const refs = findIssueRefs(body, context.repo);

  const linked = [];
  const problems = [];
  for (const ref of refs) {
    const name = `${ref.owner}/${ref.repo}#${ref.number}`;
    try {
      const { data } = await github.rest.issues.get({
        owner: ref.owner,
        repo: ref.repo,
        issue_number: ref.number,
      });
      if (data.pull_request) problems.push(`${ref.text}: ${name} is a pull request, not an issue`);
      else linked.push({ name, title: data.title, state: data.state, url: data.html_url });
    } catch {
      problems.push(`${ref.text}: no issue ${name} was found`);
    }
  }

  const summary = core.summary.addHeading('Issue link', 3);
  if (linked.length > 0) {
    summary
      .addList(linked.map((i) => `<a href="${i.url}">${i.name}</a>: ${i.title} (${i.state})`))
      .write();
    core.info(`Linked issues: ${linked.map((i) => i.name).join(', ')}`);
    for (const problem of problems) core.warning(`Ignored reference ${problem}.`);
    return;
  }

  const help =
    'Link the issue this pull request addresses in its description, for example "Closes #13", ' +
    '"subhrajeetDan/QuickChess_Backend#5" or the issue URL. Then save the description: the check runs again.';
  summary
    .addRaw(
      problems.length ? `No valid issue link. ${problems.join('; ')}.` : 'No issue link found.',
    )
    .addBreak()
    .addRaw(help)
    .write();
  core.setFailed(
    problems.length
      ? `No valid issue link (${problems.join('; ')}). ${help}`
      : `No issue link found. ${help}`,
  );
}

module.exports = checkIssueLink;
module.exports.findIssueRefs = findIssueRefs;
