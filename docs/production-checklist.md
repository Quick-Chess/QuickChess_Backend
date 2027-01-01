# Production checklist

[← Back to the README](../README.md)

Things to verify on a production server. Deploys are automatic on every merge to `main`: see [Automatic deploys](#automatic-deploys).

- [ ] **`.env` on the server**: every variable from [.env.example](../.env.example), with production
      values (see [Environment variables](../README.md#environment-variables)). The server reads `.env`
      from the folder it is started in, so the process manager must start it there
      (pm2's `exec cwd`, or systemd's `WorkingDirectory=<the backend folder>`; started elsewhere, the
      server stops at startup with "missing settings").
- [ ] **Health checks**: point your platform's liveness check at `GET /health` and readiness
      check at `GET /health/ready`. Readiness waits at most 2.5 s for the database, so give the
      check a timeout of 3 s or more.
- [ ] **HTTPS**: terminate TLS at your load balancer / platform. **Required**: the session cookie is
      `Secure`, so over plain http the browser drops it and nobody can
      log in or play.
- [ ] **nginx passes the client's IP** (GitHub issue #6): in every `location` that proxies to
      Node (the API's and the WebSocket's):

      ```nginx
      proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
      proxy_set_header X-Forwarded-Proto $scheme;
      proxy_set_header X-Real-IP $remote_addr;
      ```

      and `TRUST_PROXY_HOPS=1` in `.env` (one proxy that adds to the header). Express reads
      `X-Forwarded-For` (the address nginx appends: the logs' `ip`). **`X-Real-IP` is required
      too** (#5): the sign-in and sign-up limits count per address from it; without it, every
      visitor shares one count. Check with
      `sudo nginx -T | grep -n proxy_set_header`; after a deploy, the `ip` of your own request's
      log line must be your public IP, not `127.0.0.1`. Port 3000 must stay closed in the
      security group: a client reaching Node directly could send any `X-Forwarded-For`.

- [ ] **Restarts end live games**: games in progress are in memory, so every deploy or crash
      ends them (finished games are in the database).
- [ ] **Database**: set `DATABASE_URL` (and run `npm run db:migrate` on every deploy that
      brings new migrations; 0007 adds `insight_snapshots` and two indexes for Insights, #106;
      0008 adds better-auth's tables and `users` columns, #130; 0011 and 0012 drop the
      unused `refresh_tokens` table and `users.password_hash`, #137). The deploy migrates **before** it reloads, and a rollback
      keeps the migrated database, so a migration must also work with the version still running:
      drop a column only in a deploy after the one that stops using it. One exception, accepted
      (#137, DECISIONS Step 91): 0012 drops `users.password_hash` in the same deploy that stops
      using it. If that deploy is ever rolled back, sign-in fails until the column is back:
      `alter table users add column password_hash text;`.
- [ ] **Insights** (#106): optionally set `GIT_COMMIT=$(git rev-parse --short HEAD)` on each
      deploy, so the Insights page shows which commit runs. Readiness (`/health/ready`) answers 503 while it is unreachable.
- [ ] **Never `USE_TEST_DATABASE`** in the production `.env`: that database is public, and
      real users' data would end up in it. The server doesn't detect production by itself.
      After every deploy, check the startup log line `database connected`: it must say
      `"database":"DATABASE_URL"` and `"logs":"console and database"`.
- [ ] **Breaking API change? Apps first** (GitHub issue #100): installed Android apps keep the
      old code. Release the new APK first, then raise `MIN_ANDROID_VERSION` to its version (older
      apps get `426 UPGRADE_REQUIRED` and an update screen), then deploy the change. Raising it
      before the APK is out locks every app user out.
- [ ] **`BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`** (GitHub issue #130): a new random secret,
      not the one from your computer, and the API's public address,
      `https://chess-api.quadtekk.in`.
- [ ] **`ADMIN_USERNAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`** (GitHub issue #133): the default admin,
      created at startup if no account has that username or email. A strong password used nowhere
      else. The server refuses to start without them. Check the startup log for
      `default admin created` (or nothing, if it already exists); `default admin not created` means
      a player has that username or email: pick another and restart.
- [ ] **No settings of the old login** (GitHub issue #137): `JWT_SECRET`, `ACCESS_TOKEN_TTL`,
      `REFRESH_TOKEN_TTL` and `APP_ORIGINS` are no longer read (#131, #133, #157). Delete them from
      `.env` if they are still there.
- [ ] **A required setting added?** Add it to the server's `.env` before the merge that needs it,
      and to the End-to-end workflow (QuickChess_E2E's `e2e.yml`, which starts the backend with
      its own settings; older backends ignore unknown ones, so that change can go first).
- [ ] **No DEV-ONLY code**: search for `DEV-ONLY` and remove anything marked with it (none
      today).

## Email

Emails go out through AWS SES (GitHub issue #134). Without these settings the server runs, and
emails are logged, not sent: **new players then can't finish signing up**, since each must enter a
code sent by email (GitHub issue #18). `TEST_VERIFICATION_CODE` must not be set here: the server
refuses to start with it.

- [ ] **Domain:** in the SES console, in the region you will use, _Identities_ → _Create
      identity_ → _Domain_ → `<domain>`, with Easy DKIM. Add the three CNAME records it shows
      to the domain's DNS and wait for **Verified**.
- [ ] **SPF and DMARC:** SES's own bounce domain already passes SPF. Add a DMARC record: TXT,
      name `_dmarc`, value `v=DMARC1; p=none;` (skip it if the domain has one).
- [ ] **Out of the sandbox:** _Account dashboard_ → _Request production access_. Until AWS
      approves it, SES sends only to addresses verified in _Identities_, so not to players.
- [ ] **Send-only key:** an IAM user used for nothing else, without console access, whose only
      policy is the one below. A leaked key can then only send email, and only
      from that address (the one in `MAIL_FROM`). Create its access key
      (_Security credentials_ → _Create access key_), not SES's SMTP credentials.

      ```json
      {
        "Version": "2012-10-17",
        "Statement": [
          {
            "Effect": "Allow",
            "Action": "ses:SendEmail",
            "Resource": [
              "arn:aws:ses:<region>:<account-id>:identity/<domain>",
              "arn:aws:ses:<region>:<account-id>:configuration-set/<name>"
            ],
            "Condition": { "StringEquals": { "ses:FromAddress": "no-reply@<domain>" } }
          }
        ]
      }
      ```

      `configuration-set/<name>`: the domain's default configuration set (_Identities_ →
      `<domain>` → _Configuration set_), which SES uses for every email, so the key needs it
      too. Leave the line out if there is none. Keep open and click tracking off in it: click
      tracking rewrites the links in emails.

- [ ] **`.env`:** `AWS_REGION` (where the domain is verified), `AWS_ACCESS_KEY_ID`,
      `AWS_SECRET_ACCESS_KEY`, `MAIL_FROM=no-reply@<domain>`, then restart the server.
- [ ] **Check:** signed in as the admin, `POST /admin/test-email` with `{ "to", "subject",
"message" }` answers `sent: true`, and the email arrives (look in spam too). A refusal
      shows SES's reason ([errors-and-logs.md](errors-and-logs.md)).

## Games against the computer

Bot games (epic #16) need Stockfish on the server. They stay off (`BOT_GAMES_ENABLED=false`)
until it is installed and the load test has set the capacity limits. The step-by-step run on
EC2, with every command, is in GitHub issue #63.

- [ ] **Install the pinned release:** in the backend folder, `sudo bash scripts/install-stockfish.sh`.
      It picks the official Linux build for the CPU (x86-64 or ARM64), refuses a download whose
      SHA-256 isn't the pinned one, checks the engine answers UCI, installs it read-only under
      `/opt/stockfish/<version>/`, and prints the engine's path on its last line. Running it again
      only checks the install.
- [ ] **`.env`:** `STOCKFISH_PATH=<the printed path>`, then the capacity values from
      [bot-capacity.md](bot-capacity.md) (`BOT_ENGINE_POOL_SIZE`, `MAX_BOT_GAMES`,
      `BOT_MAX_MOVETIME_MS`). The other `BOT_*` variables keep their defaults
      ([.env.example](../.env.example)). Never `BOT_ENGINE=fake` or `BOT_FAKE_LINE`: test database
      only, and refused in production.
- [ ] **Switch on:** `BOT_GAMES_ENABLED=true`, then the deploy's reload
      (`GIT_COMMIT=$(cat .deployed-commit) pm2 reload chess-api --update-env && pm2 save`). The
      reload ends the games in progress, so do it at a quiet time.
- [ ] **Check the engine:**
  - `curl -fsS http://127.0.0.1:3000/bots` shows `"enabled":true` and the engine's name;
  - `pm2 logs chess-api --nostream | grep -E 'engine started|engine did not start'`;
  - in the app, the lobby shows **Play vs computer**.

  An engine status in `/health/ready` and on the admin page comes with #95.

- [ ] **Switch off:** `BOT_GAMES_ENABLED=false` and the same reload. The lobby hides the card,
      and `POST /games/bot` answers `503 BOT_UNAVAILABLE`. Nothing else changes, and the frontend
      needs no deploy.
- [ ] **Upgrade Stockfish:**
  1. In a pull request, change `VERSION` and both checksums in the script (from the release's
     asset list); the **Engine tests** workflow installs and tests the new version.
  2. After the merge, run the script on the server, point `STOCKFISH_PATH` at the new path and
     reload.
  3. Remove the old `/opt/stockfish/<version>` after a day.
- [ ] **Licence:** Stockfish is GPLv3, installed unmodified and run as a separate program, and
      not distributed ([THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)).

## Automatic deploys

GitHub issue #116, the same approach as AthletiQ_Backend. On every push to `main`,
[.github/workflows/deploy.yml](../.github/workflows/deploy.yml) type-checks and builds the commit;
if that passes it deploys at once (no approval step: the pull request's review is the approval), SSHes into the server, checks out that exact commit in the backend folder
and runs [scripts/deploy.sh](../scripts/deploy.sh):

1. `npm ci` + `npm run build` (the running version keeps serving);
2. `npm run db:migrate`;
3. `pm2 reload chess-api` with `GIT_COMMIT` set (the existing process is kept, never replaced);
4. waits up to 60 s for `/health/ready`;
5. not ready → checks out the previous live commit (`.deployed-commit`), rebuilds and reloads it.
   A failed build or migration never touches the running process.

**Deploys end live games** (accepted, DECISIONS.md Step 72): the reload doesn't wait for games in progress, so every merge to `main` ends them. Players see the game end; finished games are already saved. This stays until live games survive restarts (#4, phase A #53–#55).

**Migrations only move forward**: a rollback doesn't undo them, so every migration must also work
with the previous version (add columns and tables first, remove them in a later release).

**One-time setup** (the full steps with every command are in GitHub issue #116):

- [ ] Server: the backend folder is a git clone of this repo with no local edits, `origin` =
      `https://github.com/Quick-Chess/QuickChess_Backend.git` (public, so no key: the organization
      blocks deploy keys); `.env` in it; pm2 process `chess-api` started there, saved with
      `pm2 save` + `pm2 startup`.
- [ ] A separate **Actions key** in the server's `~/.ssh/authorized_keys`; port 22 open to
      `0.0.0.0/0` with key-only login (`sudo sshd -T | grep -i passwordauthentication` → `no`).
- [ ] GitHub → Settings → Environments → **`production`**: **no** required reviewers (deploys
      must not wait), deployment branch `main`.
  - Secrets: `EC2_SSH_KEY` (the Actions private key), `EC2_KNOWN_HOSTS` (the server's host key line).
  - Variables: `APP_DIR` (required: the backend folder's full path); `EC2_HOST`
    (default `chess-api.quadtekk.in`), `EC2_USER` (default `ec2-user`), `PM2_APP` (default
    `chess-api`) only if they differ.

**By hand on the server** (e.g. GitHub Actions is down), in the backend folder:

```bash
git fetch --prune origin && git checkout -q --detach origin/main && bash scripts/deploy.sh   # deploy main
git checkout -q --detach <older commit> && bash scripts/deploy.sh                             # roll back
```

| Error in the deploy log                    | Fix                                                                                           |
| ------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `Set the EC2_SSH_KEY and EC2_KNOWN_HOSTS…` | Add the secrets to the environment named exactly `production`                                 |
| `Set the APP_DIR variable…`                | Add the `APP_DIR` variable to `production`                                                    |
| `Permission denied (publickey)`            | The Actions key isn't in `authorized_keys`, or was pasted without its BEGIN/END lines         |
| `Host key verification failed`             | `EC2_KNOWN_HOSTS` is wrong, or the server was replaced                                        |
| `Connection timed out`                     | Port 22 isn't open to `0.0.0.0/0`                                                             |
| `commit is not on main`                    | The manual run was started from another branch                                                |
| `another deploy is running`                | A manual deploy is running on the server; re-run when it finishes                             |
| `pm2 process 'chess-api' not found`        | Set `PM2_APP` to the name in `pm2 ls`                                                         |
| `new version did not become ready`         | Already rolled back (the site stays up); the log above shows why                              |
| Deploy never starts (`startup_failure`)    | The workflow must start on `push`: the organization blocks `workflow_run` (GitHub issue #128) |
