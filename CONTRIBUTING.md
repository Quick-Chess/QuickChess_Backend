# Contributing to QuickChess

Thanks for helping improve QuickChess! This guide covers how work is planned, how to make a change, and how a pull request gets from "opened" to "merged".

QuickChess is two repositories that follow the same process:

- [QuickChess_Backend](https://github.com/Quick-Chess/QuickChess_Backend): the game server (this repository)
- [QuickChess_Frontend](https://github.com/Quick-Chess/QuickChess_Frontend): the web app

## Contents

- [Code of conduct](#code-of-conduct)
- [How work is tracked](#how-work-is-tracked)
- [Roles and access](#roles-and-access)
- [Step by step: from issue to merge](#step-by-step-from-issue-to-merge)
- [Branches and commits](#branches-and-commits)
- [Pull request checks](#pull-request-checks)
- [Code review and merging](#code-review-and-merging)
- [Coding standards](#coding-standards)
- [Tests](#tests)
- [Documentation](#documentation)
- [Reporting bugs and requesting features](#reporting-bugs-and-requesting-features)
- [Security issues](#security-issues)
- [Getting help](#getting-help)

---

## Code of conduct

Be respectful and constructive. Assume good intent, keep discussions about the code rather than the person, and help newcomers find their way. Harassment or abusive behaviour isn't tolerated; maintainers may remove comments or block participants who don't follow this.

## How work is tracked

### Issues

Every change starts with a GitHub issue. One issue covers one piece of work: a bug, a feature, or a task.

| Issue type  | Use for                                       |
| ----------- | --------------------------------------------- |
| **Bug**     | Something that doesn't work as intended       |
| **Feature** | New behaviour for players or admins           |
| **Task**    | Everything else: refactoring, tests, CI, docs |

**Labels** describe the kind of change and the area of code:

- **Kind:** `Bug`, `Enhancement`, `FeatureRequest`, `TechDebt`, `Documentation`
- **Area:** `module: game`, `module: socket`, `module: auth`, `module: database`, `module: api`, `module: ops`, `module: build`, `module: testing`, and so on
- **`good first issue`:** marks issues that are a good place to start

Priority, size and severity aren't labels; they're fields on the project board.

### The project board

All issues from both repositories are on the **[Quick-Chess project board](https://github.com/orgs/Quick-Chess/projects/3)**. Its **Status** shows where each issue is:

| Status               | Meaning                                                                               |
| -------------------- | ------------------------------------------------------------------------------------- |
| **Backlog**          | Planned, not started                                                                  |
| **In Design Review** | The approach is being agreed in the issue before any code is written                  |
| **Work in progress** | Someone is assigned and coding                                                        |
| **In Code Review**   | A pull request is open and waiting for review. **Required for the PR checks to pass** |
| **Done**             | Merged; the issue closes automatically                                                |

The board also has **Priority** (P0 = most urgent), **Size** (XS–XL), **Severity** (for bugs) and **Estimate** fields. Maintainers set these.

**Design review:**

- **When it applies:** features, larger changes, and anything touching the API, the WebSocket protocol or the database schema.
- **What to post:** your plan as an issue comment (what you'll change and why) before you start coding.
- **What happens next:** a maintainer moves the issue on once the approach is agreed. This step is a team agreement, and no automated check enforces it.

## Roles and access

Access is given through teams in the [Quick-Chess organization](https://github.com/orgs/Quick-Chess/teams), never to individuals.

| Who                      | Repositories | [Project board](https://github.com/orgs/Quick-Chess/projects/3) | Does                                                                                            |
| ------------------------ | ------------ | --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **maintainers**          | Admin        | Admin                                                           | Settings, rules, secrets, releases and deployments                                              |
| **code_reviewers**       | Write        | Write                                                           | Review pull requests. **An approval from this team is required to merge into `main`**           |
| **developers**           | Write        | Write                                                           | Work on their assigned issues: branches in the repository, pull requests, merging once approved |
| **Outside contributors** | Read         | –                                                               | Fork the repository and open pull requests; a reviewer helps with the board and labels          |

- **Merging into `main` needs:** an approval from a **code reviewer** (not the author), all [pull request checks](#pull-request-checks) passing, and every review conversation resolved. New commits dismiss earlier approvals. Nobody can push to `main` directly or bypass these rules, admins included.
- **Who merges:** the **author**, once those are met, with **Squash and merge** (the only method allowed): one commit per pull request on `main`, titled after the pull request.
- **Joining a team:** outside contributor → **developer** after a few good merged pull requests → **code reviewer** → **maintainer**. Ask a maintainer.

## Step by step: from issue to merge

1. **Pick or open an issue.**
   - Browse [open issues](https://github.com/Quick-Chess/QuickChess_Backend/issues). `good first issue` is a good place to start.
   - Comment that you'd like to work on one; a maintainer will assign it to you.
   - For something new, open an issue first, using the bug or feature template, so the approach can be agreed before you invest time.
2. **Agree on the approach** for anything non-trivial (**In Design Review**, see above).
3. **Get the code.**
   - **Team members** (developers, code reviewers): create a branch in this repository.
   - **Everyone else:** [fork](https://docs.github.com/en/pull-requests/collaborating-with-pull-requests/working-with-forks/fork-a-repo) the repository, clone your fork, and create a branch there.

   ```bash
   git switch main && git pull
   git switch -c fix/12-timeout-draw
   ```

   See the [README](README.md#getting-started) for setup.

4. **Make the change, with tests.**
   - Keep each pull request focused on its issue.
   - Run all checks locally before pushing:

   ```bash
   npm run check     # typecheck + lint + format check + tests
   npm run build     # backend: make sure it compiles for production
   ```

5. **Open a pull request** against `main`:
   - **Title:** a short summary of the change, for example `Fix: draw on timeout with same-coloured bishops`.
   - **Description:** fill in the template. It **must** contain a closing keyword with the issue number, for example `Closes #12`. Several issues: one `Closes #N` each.
6. **Get the checks green** (see [Pull request checks](#pull-request-checks)):
   - the issue is **assigned to you**,
   - its Status is **In Code Review**,
   - the PR has the `READY_FOR_REVIEW` label: add it when the PR is ready for review. Before that, no checks run.

   If you can't edit the board or labels (for example from a fork), ask a maintainer in the pull request and they'll do it.

7. **Address review feedback.**
   - Push more commits to the same branch; don't open a new pull request.
   - Reply to each comment. **Every review conversation must be resolved** before merging.
   - New commits dismiss earlier approvals, so the reviewer looks again.
8. **Merge.**
   - Once a **code reviewer** has approved and every check passes, **you merge it** with **Squash and merge** (the only option).
   - The issue then closes and moves to **Done**, and the branch is deleted automatically (a **Restore branch** button stays on the pull request).

## Branches and commits

**Branches:**

- **Name:** `<type>/<issue-number>-<short-description>`, lower case with hyphens:

| Prefix   | For                                        |
| -------- | ------------------------------------------ |
| `feat/`  | New features                               |
| `fix/`   | Bug fixes                                  |
| `test/`  | Tests only                                 |
| `docs/`  | Documentation only                         |
| `ci/`    | GitHub Actions and checks                  |
| `chore/` | Maintenance: dependencies, config, cleanup |

Examples: `fix/13-token-id-length`, `feat/21-ratings`, `docs/48-contributing-guide`.

- **Branch from the latest `main`.** Never commit directly to `main`; it's protected and only accepts merged pull requests.

**Commits:**

- **Subject line:** imperative mood, under about 72 characters. For example `Fix draw on timeout with same-coloured bishops`, not `fixed stuff`.
- **Body (optional):** explain _why_, not just what, and reference the issue (`Refs #13`).
- **Size:** keep commits focused. A pull request may have several commits.

**Keeping up to date:** if `main` moves on while your pull request is open, use **Update branch** on the pull request, or merge `main` into your branch locally. Don't force-push over commits a reviewer has already looked at.

## Pull request checks

Every pull request runs **one workflow, PR checks**, with ten checks. **All are required** to merge into `main`, End-to-end included (since GitHub issue #143).

**Nothing runs until the pull request has the `READY_FOR_REVIEW` label.** Until then only **Ready for review** runs, and fails within seconds. That is on purpose: GitHub counts a skipped required check as passed, so this failing gate keeps an unlabelled pull request from being merged.

| Check                            | Passes when                                                                                     | How to fix a failure                                                                           |
| -------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| **Ready for review**             | The PR has the `READY_FOR_REVIEW` label                                                         | Add the label when the PR is ready (maintainers can add it for you). Everything else then runs |
| **Linked issue**                 | The description closes at least one issue (`Closes #12`, `Fixes owner/repo#12` or an issue URL) | Edit the description. Keywords inside code blocks or HTML comments don't count                 |
| **Issue assigned to PR author**  | Every closed issue is assigned to the PR's author                                               | Ask a maintainer to assign the issue to you, then **Re-run**                                   |
| **Issue status: In Code Review** | Every closed issue's Status is **In Code Review** on the board                                  | Set the Status (sidebar → Projects → Status), or ask a maintainer, then **Re-run**             |
| **Type check (TypeScript)**      | `npm run typecheck` passes                                                                      | Run it locally and fix the errors                                                              |
| **Lint (ESLint)**                | `npm run lint` passes                                                                           | `npm run lint:fix` fixes most problems                                                         |
| **Formatting (Prettier)**        | `npm run format:check` passes                                                                   | Run `npm run format` and commit the result                                                     |
| **Unit tests (Jest)**            | `npm test` passes                                                                               | Run the tests locally; see [Tests](#tests)                                                     |
| **Production build**             | `npm run build` passes                                                                          | Run it locally                                                                                 |
| **End-to-end**                   | The Playwright suite (QuickChess_E2E) passes with this change                                   | Open the run's summary; download the `playwright-report-…` artifact (traces, videos)           |

**Things to know:**

- **Changing an issue doesn't restart the checks.** After you assign the issue or change its Status, open the failed check (**Issue assigned to PR author** or **Issue status: In Code Review**) and press **Re-run**. Both only run once **Linked issue** passes. Adding the label, pushing a commit or editing the description starts a new run by itself.
- **If a check's settings changed on `main`** (for example a renamed check), a re-run still uses the old settings. Get a fresh run instead: **Update branch**, or push a commit.
- **Pull requests from forks:** GitHub gives fork runs no secrets, and the board can only be read with one. So for forks, **Issue status: In Code Review** passes with a notice instead of reading the board, and the code reviewer checks the Status.
- **First-time fork contributors:** a maintainer has to approve the workflow run before any checks start. This is a GitHub safety feature.

After each merge, **Main build** checks that `main` still builds.

## Code review and merging

- **Approvals:** every pull request needs an approving review from a **code reviewer** (see [Roles and access](#roles-and-access)); your own approval doesn't count. New commits dismiss earlier approvals, and every review conversation must be resolved.
- **What reviewers look for:**
  - correctness and edge cases
  - tests for the change
  - no unrelated changes
  - clear names and comments where the _why_ isn't obvious
  - updated docs
- **Merging:** the **author** merges, with **Squash and merge**, once the approval and all checks are in. Reviewers don't need to come back to click merge.
- **Branch cleanup:** branches are deleted automatically after merging.

## Coding standards

- **TypeScript in strict mode.** Avoid `any`, and avoid type assertions (`as`) where a proper type works.
- **Formatting is Prettier's job.** Don't hand-format. Set your editor to format on save with the repository's `.prettierrc.json`.
- **Linting:** fix lint errors rather than disabling rules. If disabling one is truly needed, add a comment explaining why.
- **Layers:**
  - A request flows **route → controller → service → repository**.
  - Controllers handle HTTP only; services hold the rules; repositories hold SQL.
  - Only `src/game/chess-rules.ts` uses chess.js.
  - Read environment variables only through `src/config/env.ts`.
- **Errors:**
  - Throw the classes in `src/lib/errors` with a stable `code`.
  - Never send internal error messages to clients.
- **Database changes:**
  - Edit `src/db/schema/`, then run `npm run db:generate` and commit the generated migration.
  - Never edit an applied migration or change tables by hand.
  - Try the migration on **your own PostgreSQL** (`DATABASE_URL` + `npm run db:migrate`, see the [README](README.md#use-your-own-postgresql-instead-optional)). The shared test database can't be migrated by contributors; once your pull request is merged, the maintainers' automation applies the migration there.
- **The shared test database is public:**
  - Use fake data only: never a real email or password.
  - Everything older than 7 days is deleted every night, and logs are never saved in it.
  - Details: [docs/test-database.md](docs/test-database.md).
  - Don't rely on data in it for tests; tests use in-memory repositories.
- **Secrets:**
  - Never commit `.env`, keys or connection strings.
  - The one exception is `src/db/test_db.config.ts`: the shared test database's restricted, public login, on purpose. Never put any other connection string there.
  - Add new variables to `.env.example` with a placeholder.
- **Decisions:** for a design choice others will wonder about later, add a short entry to [DECISIONS.md](DECISIONS.md): the decision, why, and alternatives considered.

## Tests

- **Every change needs tests.** A bug fix starts with a test that fails without the fix.
- **Don't delete or weaken an existing test** without a replacement that covers the same behaviour, and explain why in the pull request.
- **Where tests go:**
  - Unit tests: `tests/unit/`, mirroring `src/`.
  - HTTP and WebSocket tests: `tests/integration/`.
- **No real services:** tests use in-memory repositories and fake timers, so they never need a database, network or real waiting.
- **Coverage:** `npm run test:coverage` shows what your change covers: `reports/index.html` has
  the totals, failed tests and least-covered files, linking the full test report and coverage
  report. Every pull request shows the same summary on its **Unit tests** check and attaches the
  reports (artifact `test-reports`); the latest for `main` is at
  https://quick-chess.github.io/QuickChess_Backend/. No percentage gate: a pull request fails only
  when a test fails.

## Documentation

Update the docs in the same pull request as the code:

- [README.md](README.md): setup, environment variables, scripts
- [docs/](docs/): API, WebSocket protocol, errors, architecture
- [.env.example](.env.example): every environment variable
- [AGENTS.md](AGENTS.md) and [docs/codebase-map.md](docs/codebase-map.md): the short project context and the file-by-file map, read by new contributors and AI coding assistants. Update them when you add, rename or remove files, or change commands, structure or rules.
- User-facing guides live in the [frontend's docs](https://github.com/Quick-Chess/QuickChess_Frontend/tree/main/docs).

## Reporting bugs and requesting features

Open an issue with the matching template:

- **Bug report:**
  - steps to reproduce
  - expected and actual behaviour
  - browser and operating system
  - any **request id** from an error message (it lets us find the server logs)
- **Feature request:**
  - the problem you want solved
  - your proposed solution
  - alternatives you considered

Search existing issues first to avoid duplicates.

## Security issues

**Don't open public issues for security vulnerabilities.** Report them privately: **Security → Report a vulnerability** in the repository. Include steps to reproduce and the impact. We'll respond as soon as we can.

## Getting help

- **About an issue:** ask in its comments.
- **About your pull request:** ask in the pull request.
- **Setup problems:** check the [README's troubleshooting table](README.md#troubleshooting) first, then open an issue.

Thank you for contributing! ♟️
