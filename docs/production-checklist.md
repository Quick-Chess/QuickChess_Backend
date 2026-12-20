# Production checklist

[← Back to the README](../README.md)

Things to verify on a production server. (The deployment itself is handled by the maintainers.)

- [ ] **`.env` on the server**: every variable from [.env.example](../.env.example), with production
      values (see [Environment variables](../README.md#environment-variables)). The server reads `.env`
      from the folder it is started in, so the systemd service needs
      `WorkingDirectory=<the backend folder>` (without it, systemd starts in `/` and the server
      stops at startup with "missing settings").
- [ ] **Health checks**: point your platform's liveness check at `GET /health` and readiness
      check at `GET /health/ready`. Readiness waits at most 2.5 s for the database, so give the
      check a timeout of 3 s or more.
- [ ] **HTTPS**: terminate TLS at your load balancer / platform. **Required**: the session cookie is
      `Secure`, so over plain http the browser drops it and nobody can
      log in or play.
- [ ] **Restarts end live games**: games in progress are in memory, so every deploy or crash
      ends them (finished games are in the database).
- [ ] **Database**: set `DATABASE_URL` (and run `npm run db:migrate` on every deploy that
      brings new migrations; 0007 adds `insight_snapshots` and two indexes for Insights, #106).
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
- [ ] **`JWT_SECRET`**: a new random secret, not the one from your computer.
- [ ] **No DEV-ONLY code**: search for `DEV-ONLY` and remove anything marked with it (none
      today).
