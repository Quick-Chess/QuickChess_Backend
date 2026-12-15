/**
 * PR check "Linked issue": the pull request must close at least one issue, and every issue it
 * closes must be
 *   - an existing issue (not a pull request),
 *   - on the team board with Status "In review",
 *   - assigned to the pull request's author (among others, if any).
 *
 * Closing references, anywhere in the description (case doesn't matter, ":" optional):
 *   Closes #13 · Fixes owner/repo#13 · Resolves https://github.com/owner/repo/issues/13
 * (also close/closed, fix/fixed, resolve/resolved). Merging closes those issues, and the board's
 * "Item closed" workflow then moves them to Done.
 *
 * Runs in .github/workflows/pr-issue-checks.yml through actions/github-script, with a token that
 * can read the board (secret PROJECT_TOKEN).
 */

const KEYWORD = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+`;
const ISSUE_URL = String.raw`https://github\.com/([\w.-]+)/([\w.-]+)/issues/(\d+)`;
const CROSS_REPO = String.raw`([\w.-]+)/([\w.-]+)#(\d+)`;
const SAME_REPO = String.raw`#(\d+)`;
const CLOSING_REF = new RegExp(`${KEYWORD}(?:${ISSUE_URL}|${CROSS_REPO}|${SAME_REPO})\\b`, 'gi');

/** The issues a description closes: [{ owner, repo, number, text }], without duplicates. */
function findClosingRefs(body, current) {
  const refs = new Map();
  for (const m of body.matchAll(CLOSING_REF)) {
    const [owner, repo, number] = m[3]
      ? [m[1], m[2], m[3]]
      : m[6]
        ? [m[4], m[5], m[6]]
        : [current.owner, current.repo, m[7]];
    const key = `${owner}/${repo}#${number}`.toLowerCase();
    if (!refs.has(key)) refs.set(key, { owner, repo, number: Number(number), text: m[0].trim() });
  }
  return [...refs.values()];
}

const ISSUE_QUERY = `
  query ($owner: String!, $repo: String!, $number: Int!) {
    repository(owner: $owner, name: $repo) {
      issueOrPullRequest(number: $number) {
        __typename
        ... on Issue {
          title
          url
          assignees(first: 20) { nodes { login } }
          projectItems(first: 20) {
            nodes {
              project { number owner { ... on User { login } ... on Organization { login } } }
              status: fieldValueByName(name: "Status") {
                ... on ProjectV2ItemFieldSingleSelectValue { name }
              }
            }
          }
        }
      }
    }
  }`;

/** What's wrong with one closed issue (empty when nothing), plus what was found. */
async function checkIssue(github, ref, author, board) {
  const name = `${ref.owner}/${ref.repo}#${ref.number}`;
  let found;
  try {
    const data = await github.graphql(ISSUE_QUERY, {
      owner: ref.owner,
      repo: ref.repo,
      number: ref.number,
    });
    found = data.repository?.issueOrPullRequest;
  } catch {
    found = undefined;
  }
  if (!found) return { name, problems: [`${name}: no such issue`] };
  if (found.__typename !== 'Issue') return { name, problems: [`${name} is a pull request`] };

  const problems = [];
  const item = found.projectItems.nodes.find(
    (node) =>
      node.project.number === board.number &&
      node.project.owner.login.toLowerCase() === board.owner.toLowerCase(),
  );
  const status = item?.status?.name;
  if (!item) {
    problems.push(`${name} is not on the team board: add it and set Status to "${board.status}"`);
  } else if (status !== board.status) {
    problems.push(
      `${name} has Status "${status ?? 'none'}" on the board: set it to "${board.status}"`,
    );
  }

  const assignees = found.assignees.nodes.map((node) => node.login);
  if (!assignees.some((login) => login.toLowerCase() === author.toLowerCase())) {
    problems.push(
      `${name} is assigned to ${assignees.length ? assignees.join(', ') : 'nobody'}: ` +
        `assign it to the pull request author, ${author}`,
    );
  }
  return { name, title: found.title, url: found.url, status, assignees, problems };
}

async function checkIssueLink({ github, context, core, board }) {
  const pr = context.payload.pull_request;
  const author = pr.user.login;
  const refs = findClosingRefs(pr.body ?? '', context.repo);
  const summary = core.summary.addHeading('Linked issue', 3);

  if (refs.length === 0) {
    const message =
      'The description closes no issue. Add a line such as "Closes #13" (or Fixes / Resolves; ' +
      'another repository: "Closes owner/repo#13"), then save the description: the check runs again.';
    await summary.addRaw(message).write();
    core.setFailed(message);
    return;
  }

  const results = [];
  for (const ref of refs) results.push(await checkIssue(github, ref, author, board));
  const problems = results.flatMap((result) => result.problems);

  await summary
    .addTable([
      [
        { data: 'Issue', header: true },
        { data: 'Board status', header: true },
        { data: 'Assignees', header: true },
        { data: 'Result', header: true },
      ],
      ...results.map((r) => [
        r.url ? `<a href="${r.url}">${r.name}</a> ${r.title}` : r.name,
        r.status ?? '–',
        r.assignees?.join(', ') || '–',
        r.problems.length ? `❌ ${r.problems.join('; ')}` : '✅',
      ]),
    ])
    .write();

  if (problems.length === 0) {
    core.info(`Closes ${results.map((r) => r.name).join(', ')}: In review, assigned to ${author}.`);
    return;
  }
  for (const problem of problems) core.error(problem);
  core.setFailed(
    `${problems.join('. ')}. After fixing it on GitHub, press "Re-run" on this check ` +
      "(board changes don't start it by themselves).",
  );
}

module.exports = checkIssueLink;
module.exports.findClosingRefs = findClosingRefs;
