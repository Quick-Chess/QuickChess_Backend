/**
 * Pull request checks about the issues a pull request closes. Three checks, each its own line
 * on the pull request:
 *
 *   Linked issue                  the description closes at least one existing issue
 *   Issue assigned to PR author   the author is among the assignees of every closed issue
 *   Issue status: In Code Review       every closed issue is on the team board with Status "In Code Review"
 *
 * Closing references, anywhere in the description (case doesn't matter, ":" optional):
 *   Closes #13 · Fixes owner/repo#13 · Resolves https://github.com/owner/repo/issues/13
 * (also close/closed, fix/fixed, resolve/resolved). Merging closes those issues, and the board's
 * "Item closed" workflow then moves them to Done.
 *
 * Used through actions/github-script by .github/workflows/pr-issue-checks.yml (the first two,
 * with the workflow's own token) and pr-checks.yml (the board, with PROJECT_TOKEN). Pull requests
 * from forks get no secrets there,
 * so for them pr-issue-status.yml (pull_request_target) checks the board as
 * "Issue status: In Code Review (fork)", and pr-checks.yml reads that result (checkForkStatus).
 */

const KEYWORD = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+`;
const ISSUE_URL = String.raw`https://github\.com/([\w.-]+)/([\w.-]+)/issues/(\d+)`;
const CROSS_REPO = String.raw`([\w.-]+)/([\w.-]+)#(\d+)`;
const SAME_REPO = String.raw`#(\d+)`;
const CLOSING_REF = new RegExp(`${KEYWORD}(?:${ISSUE_URL}|${CROSS_REPO}|${SAME_REPO})\\b`, 'gi');

/** How to fix a check that board or assignee changes don't start again by themselves. */
const RERUN =
  'After fixing it on GitHub, press "Re-run" on this check: issue changes don\'t start it.';

/**
 * The text GitHub reads closing keywords in: without code blocks, inline code and HTML comments
 * (e.g. a pull request template's examples), where GitHub ignores them too.
 */
function readableText(body) {
  return body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1/gm, ' ')
    .replace(/(`+)[\s\S]*?\1/g, ' ');
}

/** The issues a description closes: [{ owner, repo, number, name }], without duplicates. */
function findClosingRefs(body, current) {
  const refs = new Map();
  for (const m of readableText(body).matchAll(CLOSING_REF)) {
    const [owner, repo, number] = m[3]
      ? [m[1], m[2], m[3]]
      : m[6]
        ? [m[4], m[5], m[6]]
        : [current.owner, current.repo, m[7]];
    const name = `${owner}/${repo}#${number}`;
    if (!refs.has(name.toLowerCase())) {
      refs.set(name.toLowerCase(), { owner, repo, number: Number(number), name });
    }
  }
  return [...refs.values()];
}

/** Each closed issue as GitHub has it ({ ref, issue } with issue undefined when not found). */
async function loadIssues(github, refs) {
  const query = `
    query ($owner: String!, $repo: String!, $number: Int!) {
      repository(owner: $owner, name: $repo) {
        issueOrPullRequest(number: $number) {
          __typename
          ... on Issue {
            title
            url
            repository { nameWithOwner }
            assignees(first: 20) { nodes { login } }
          }
        }
      }
    }`;
  const loaded = [];
  for (const ref of refs) {
    let issue;
    try {
      const data = await github.graphql(query, {
        owner: ref.owner,
        repo: ref.repo,
        number: ref.number,
      });
      issue = data.repository?.issueOrPullRequest ?? undefined;
    } catch {
      issue = undefined;
    }
    loaded.push({ ref, issue });
  }
  return loaded;
}

/**
 * The Status of every issue on the board, by "owner/repo#number" (lower case). Read from the
 * board's side: an issue doesn't list a board owned by a different account (e.g. a repository in
 * an organization on a user's board).
 * `board`: { owner, ownerType: 'user' | 'organization', number }.
 */
async function loadBoardStatuses(github, board) {
  const query = `
    query ($owner: String!, $number: Int!, $after: String) {
      ${board.ownerType === 'organization' ? 'organization' : 'user'}(login: $owner) {
        projectV2(number: $number) {
          items(first: 100, after: $after) {
            pageInfo { hasNextPage endCursor }
            nodes {
              content { ... on Issue { number repository { nameWithOwner } } }
              status: fieldValueByName(name: "Status") {
                ... on ProjectV2ItemFieldSingleSelectValue { name }
              }
            }
          }
        }
      }
    }`;
  const statuses = new Map();
  let after = null;
  for (;;) {
    const data = await github.graphql(query, { owner: board.owner, number: board.number, after });
    const project = (data.user ?? data.organization)?.projectV2;
    if (!project)
      throw new Error(`Board ${board.owner} #${board.number} not found or not readable`);
    for (const node of project.items.nodes) {
      if (!node.content?.repository) continue;
      const key = `${node.content.repository.nameWithOwner}#${node.content.number}`.toLowerCase();
      statuses.set(key, node.status?.name ?? null);
    }
    if (!project.items.pageInfo.hasNextPage) return statuses;
    after = project.items.pageInfo.endCursor;
  }
}

/** Report the outcome: a table in the run summary, and the check's pass/fail. */
async function report(core, title, rows, problems, passMessage, rerun) {
  await core.summary
    .addHeading(title, 3)
    .addTable([
      [
        { data: 'Issue', header: true },
        { data: 'Found', header: true },
        { data: 'Result', header: true },
      ],
      ...rows,
    ])
    .write();
  if (problems.length === 0) {
    core.info(passMessage);
    return;
  }
  for (const problem of problems) core.error(problem);
  core.setFailed(`${problems.join('. ')}.${rerun ? ` ${RERUN}` : ''}`);
}

const link = (ref, issue) =>
  issue?.url ? `<a href="${issue.url}">${ref.name}</a> ${issue.title}` : ref.name;

/** The closing references, or undefined after failing the check when there are none. */
function closingRefsOrFail(context, core) {
  const refs = findClosingRefs(context.payload.pull_request.body ?? '', context.repo);
  if (refs.length > 0) return refs;
  core.setFailed(
    'The description closes no issue. Add a line such as "Closes #13" (or Fixes / Resolves; ' +
      'another repository: "Closes owner/repo#13"), then save the description: the checks run again.',
  );
  return undefined;
}

/** Check "Linked issue": at least one closing reference, each an existing issue. */
async function checkLinkedIssue({ github, context, core }) {
  const refs = closingRefsOrFail(context, core);
  if (!refs) return;
  const loaded = await loadIssues(github, refs);
  const problems = [];
  const rows = loaded.map(({ ref, issue }) => {
    let problem;
    if (!issue) problem = `${ref.name}: no such issue`;
    else if (issue.__typename !== 'Issue') problem = `${ref.name} is a pull request, not an issue`;
    if (problem) problems.push(problem);
    return [link(ref, issue), issue ? 'issue' : '–', problem ? `❌ ${problem}` : '✅'];
  });
  await report(
    core,
    'Linked issue',
    rows,
    problems,
    `Closes ${refs.map((r) => r.name).join(', ')}.`,
    false,
  );
}

/** Check "Issue assigned to PR author": the author is an assignee of every closed issue. */
async function checkAssignee({ github, context, core }) {
  const refs = closingRefsOrFail(context, core);
  if (!refs) return;
  const author = context.payload.pull_request.user.login;
  const loaded = await loadIssues(github, refs);
  const problems = [];
  const rows = loaded.map(({ ref, issue }) => {
    const assignees = issue?.assignees?.nodes.map((node) => node.login) ?? [];
    let problem;
    if (issue?.__typename !== 'Issue') problem = `${ref.name} is not an issue (see Linked issue)`;
    else if (!assignees.some((login) => login.toLowerCase() === author.toLowerCase())) {
      problem =
        `${ref.name} is assigned to ${assignees.length ? assignees.join(', ') : 'nobody'}: ` +
        `assign it to the pull request author, ${author}`;
    }
    if (problem) problems.push(problem);
    return [link(ref, issue), assignees.join(', ') || '–', problem ? `❌ ${problem}` : '✅'];
  });
  await report(
    core,
    'Issue assigned to PR author',
    rows,
    problems,
    `${refs.map((r) => r.name).join(', ')}: assigned to ${author}.`,
    true,
  );
}

/** Check "Issue status: In Code Review": every closed issue is on the board with that Status. */
async function checkStatus({ github, context, core, board }) {
  const refs = closingRefsOrFail(context, core);
  if (!refs) return;
  const [loaded, statuses] = await Promise.all([
    loadIssues(github, refs),
    loadBoardStatuses(github, board),
  ]);
  const problems = [];
  const rows = loaded.map(({ ref, issue }) => {
    // The issue's real repository (a moved repository's old name still resolves).
    const key = `${issue?.repository?.nameWithOwner ?? `${ref.owner}/${ref.repo}`}#${ref.number}`;
    const onBoard = statuses.has(key.toLowerCase());
    const status = statuses.get(key.toLowerCase()) ?? undefined;
    let problem;
    if (issue?.__typename !== 'Issue') problem = `${ref.name} is not an issue (see Linked issue)`;
    else if (!onBoard) {
      problem = `${ref.name} is not on the team board: add it, with Status "${board.status}"`;
    } else if (status !== board.status) {
      problem = `${ref.name} has Status "${status ?? 'none'}": set it to "${board.status}"`;
    }
    if (problem) problems.push(problem);
    return [link(ref, issue), status ?? '–', problem ? `❌ ${problem}` : '✅'];
  });
  await report(
    core,
    `Issue status: ${board.status}`,
    rows,
    problems,
    `${refs.map((r) => r.name).join(', ')}: ${board.status}.`,
    true,
  );
}

/** The check that pr-issue-status.yml posts for pull requests from forks. */
const FORK_STATUS_CHECK = 'Issue status: In Code Review (fork)';

/**
 * For a pull request from a fork: pass or fail with the result of FORK_STATUS_CHECK on the pull
 * request's commit, waiting up to `waitMs` for it to finish.
 */
async function checkForkStatus({ github, context, core, waitMs = 4 * 60_000 }) {
  const ref = context.payload.pull_request.head.sha;
  const deadline = Date.now() + waitMs;
  for (;;) {
    const { data } = await github.rest.checks.listForRef({
      owner: context.repo.owner,
      repo: context.repo.repo,
      ref,
      check_name: FORK_STATUS_CHECK,
      filter: 'latest',
    });
    const run = data.check_runs[0];
    if (run?.status === 'completed') {
      if (run.conclusion === 'success') {
        core.info(`${FORK_STATUS_CHECK} passed: ${run.html_url}`);
      } else {
        core.setFailed(
          `${FORK_STATUS_CHECK} ${run.conclusion}: see ${run.html_url} for which issue isn't ` +
            `In Code Review. After fixing it, re-run that check, then this one.`,
        );
      }
      return;
    }
    if (Date.now() > deadline) {
      core.setFailed(
        `Pull requests from forks get no secrets here, so the board is checked by ` +
          `"${FORK_STATUS_CHECK}" (pull_request_target), and it ${run ? 'has not finished' : 'did not run'}. ` +
          `If GitHub's Actions policy blocks pull_request_target, a repository admin allows it ` +
          `(Settings → Actions → Policies), then re-runs this check.`,
      );
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

module.exports = {
  checkLinkedIssue,
  checkAssignee,
  checkStatus,
  checkForkStatus,
  findClosingRefs,
  FORK_STATUS_CHECK,
};
