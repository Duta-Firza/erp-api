# erp-api

Backend API of BILO by Duta Firza, the Duta Firza Group ERP.

This repository is a submodule of the superproject [Duta-Firza/erp](https://github.com/Duta-Firza/erp).
The superproject holds all documentation, specs, the roadmap and the progress board. Clone the
superproject, not this repo alone:

```bash
git clone --recurse-submodules https://github.com/Duta-Firza/erp.git
```

Stack: Node.js 24, NestJS 11 (Fastify adapter), PostgreSQL 18 with Drizzle ORM, Redis 8 with BullMQ,
zod (`nestjs-zod`) with OpenAPI, pino, Vitest with Testcontainers, Biome, pnpm.

## Requirements

- Node.js 24 (see `.node-version`) and pnpm 10 (`corepack enable` picks the version from
  `package.json`).
- Docker, for the local services and for the integration tests (Testcontainers).

## Setup

```bash
# In the superproject root: start PostgreSQL 18, Redis 8, Garage and Mailpit (see infra/README.md)
scripts/services.sh up

cd erp-api
pnpm install
cp .env.example .env   # the defaults match the local services
pnpm db:migrate        # apply migrations as erp_owner
pnpm cli storage:setup # bucket CORS rule for browser uploads (after adding the S3 keys to .env)
pnpm cli db:seed       # demo data (see "Command-line tasks")
pnpm dev               # API on http://127.0.0.1:3000/api
pnpm dev:worker        # BullMQ worker, in a second terminal
```

`pnpm cli db:seed` creates the demo data listed below. Seeded users sign in with the password
`dev-seed-password`. The two seeded admins (`admin@example.test`, `df18.admin@example.test`) also use
two-step verification (OPS-05) with the published development secret
`MJUWY3ZNMRSXMLLUN52HALLTMVRXEZLU`: after the password, enter the code that
`pnpm cli mfa:code --email <email>` prints, or add the secret to an authenticator app once. A code
is accepted only once, so wait for the next one (30 seconds) before signing in again. On a database
seeded before OPS-05, run `pnpm db:migrate` and then `pnpm cli db:seed` again: it is idempotent and
only turns on 2FA for the two admins.

## Environment

The API, the worker and the scripts validate the environment with one zod schema
(`src/config/env.ts`) at startup and stop with a readable list of problems if it is invalid. The npm
scripts load `.env` with Node's `--env-file-if-exists`. Real environments set the variables directly.

| Variable | Default | Used by | Purpose |
|---|---|---|---|
| `NODE_ENV` | `development` | all | `development`, `test` or `production`. Pretty logs only in development. |
| `PORT` | `3000` | API | HTTP port. The API listens on `0.0.0.0` in production, on `127.0.0.1` otherwise. |
| `LOG_LEVEL` | `info` | all | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent`. |
| `DATABASE_URL` | — | API, worker | Runtime connection as `erp_app`. Startup fails if it uses the same role as `DATABASE_MIGRATION_URL`. |
| `DATABASE_MIGRATION_URL` | — | `db:migrate` | Owner connection as `erp_owner`. Only the migration script uses it. |
| `REDIS_URL` | — | API, worker | `redis://` or `rediss://` URL for BullMQ, the cache and login rate limits. |
| `APP_ORIGIN` | — | API | Origin of the web app (`http://localhost:5173` in development). State-changing requests from another `Origin` get `403 ORIGIN_NOT_ALLOWED`. |
| `COOKIE_SECURE` | `true` | API | `Secure` flag of the `erp_session` cookie. `false` only for local HTTP development; refused when `NODE_ENV=production`. |
| `TRUST_PROXY` | `false` | API | Fastify `trustProxy`: `true`, `false`, a hop count, or comma-separated proxy addresses or CIDRs. Behind Caddy, set it so the client IP comes from `X-Forwarded-For`. |
| `SESSION_IDLE_DAYS` | `30` | API | Idle timeout of a session (sliding expiry). |
| `SESSION_MAX_DAYS` | `90` | API | Maximum lifetime of a session, from login. |
| `LOGIN_MAX_FAILURES_PER_EMAIL` | `5` | API | Failed logins for one email within the window before the email is locked. |
| `LOGIN_MAX_FAILURES_PER_IP` | `20` | API | Failed logins from one IP within the window before the IP is blocked for the rest of it. |
| `LOGIN_FAILURE_WINDOW_MINUTES` | `15` | API | Length of the failure-counting window. |
| `LOGIN_LOCKOUT_MINUTES` | `15` | API | How long a locked email stays locked. |
| `SMTP_HOST` | `localhost` outside production | worker | SMTP server for transactional email (PLT-03). Required when `NODE_ENV=production`. |
| `SMTP_PORT` | `1025` | worker | SMTP port (Mailpit's locally; follow `SMTP_PORT` in the superproject's `infra/.env`). |
| `SMTP_SECURE` | `false` | worker | `true`: TLS from the start (port 465). `false`: plain, upgraded with STARTTLS when the server offers it. |
| `SMTP_USER`, `SMTP_PASSWORD` | — | worker | SMTP credentials, both or neither. The password is never logged. |
| `MAIL_FROM` | `BILO by Duta Firza <no-reply@example.test>` outside production | worker | Sender of every email: an address or `Name <address>`. Required when `NODE_ENV=production`. |
| `S3_ENDPOINT` | `http://localhost:3900` outside production | API, worker, CLI | S3-compatible object storage (PLT-02, ADR 0008). Presigned URLs use it, so browsers must reach it. Required when `NODE_ENV=production`. |
| `S3_REGION` | `garage` | API, worker, CLI | The store's region (`garage` for Garage). |
| `S3_BUCKET` | `erp` | API, worker, CLI | The private bucket. |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | — | API, worker, CLI | The bucket's key, both or neither (required in production; locally, copy them from the superproject's `infra/.env` or compose defaults). Without them uploads answer `503 STORAGE_UNAVAILABLE` and logo URLs are null. Never logged. |
| `S3_FORCE_PATH_STYLE` | `true` | API, worker, CLI | Path-style addressing (`<endpoint>/<bucket>/<key>`), needed for Garage. |
| `GEOCODER_PROVIDER` | `geoapify` with a key, else `none` | API, worker | Reverse geocoding (ATT-05, ADR 0012): `geoapify`, `nominatim` (a self-hosted instance only; the public OpenStreetMap service is refused) or `none` (no calls, addresses stay empty: development and CI). |
| `GEOCODER_API_KEY` | — | API, worker | Geoapify key, required for `geoapify`. A secret: sent in the `x-api-key` header, never in a URL or a log. |
| `GEOCODER_URL` | — | API, worker | The self-hosted Nominatim base URL (required for `nominatim`), or another Geoapify base URL (`https://api-eu.geoapify.com/v1`). |
| `GEOCODER_RATE_PER_SECOND` | `2` | worker | Provider calls per second across all workers (the `attendance-geocode` queue's limiter). |
| `WEB_PUSH_VAPID_PUBLIC_KEY`, `WEB_PUSH_VAPID_PRIVATE_KEY` | — | API, worker | Web Push (PLT-04, ADR 0013): the VAPID key pair from `pnpm cli push:vapid-keys`. Both or neither; without them push is off (`GET /api/v1/push/config` answers `enabled: false`). The private key is a secret. |
| `WEB_PUSH_SUBJECT` | `mailto:` + the `MAIL_FROM` address | worker | The VAPID contact, a `mailto:` or `https:` URL (never localhost). |
| `WEB_PUSH_ALLOWED_HOSTS` | — | API | Extra push service hosts, comma-separated, on top of `fcm.googleapis.com`, `push.services.mozilla.com`, `push.apple.com` and `notify.windows.com`. |
| `MFA_ENCRYPTION_KEY` | a published development key outside production | API, worker, CLI | Encrypts TOTP secrets at rest (OPS-05, ADR 0016): 32 random bytes in base64 (`openssl rand -base64 32`). **A secret, required in production.** Back it up apart from the database backups: losing it disables every 2FA. |
| `MFA_ENCRYPTION_KEY_PREVIOUS` | — | API, worker, CLI | The previous key during a rotation: rows it sealed still open. Set it with the new `MFA_ENCRYPTION_KEY`, run `pnpm cli mfa:rotate-key`, then remove it. |
| `MFA_ENFORCE_FOR_ADMINS` | `true` | API | Admin roles (any group role, `company_admin` or `hr_admin` in any company) must set up 2FA before using the API (`403 MFA_SETUP_REQUIRED` outside the setup allowlist). `false` is for local experiments only and is refused when `NODE_ENV=production`. |
| `API_DOCS_ENABLED` | `true`, but `false` when `NODE_ENV=production` | API | Serve Swagger UI and the OpenAPI JSON at `/api/docs`. |
| `APP_ENVIRONMENT` | `NODE_ENV` | API, worker | OPS-04: `development`, `test`, `staging` or `production`. Shown on "Status sistem", handed to the web by `GET /api/v1/client-config`, and the default Sentry environment. Staging runs with `NODE_ENV=production` and `APP_ENVIRONMENT=staging`. |
| `APP_RELEASE` | — | API, worker | The git SHA of the build, set by the image build (OPS-01). Shown on "Status sistem" and in the worker heartbeat; the default Sentry release is `erp-api@<APP_RELEASE>`. |
| `SENTRY_DSN` | — | API, worker | The `bilo-api` Sentry project (OPS-04, ADR 0015). Without it error tracking is off. Shown only as on or off. |
| `SENTRY_ENVIRONMENT` | `APP_ENVIRONMENT` | API, worker | Overrides the Sentry environment. |
| `SENTRY_RELEASE` | `erp-api@<APP_RELEASE>` | API, worker | Overrides the Sentry release. |
| `SENTRY_SAMPLE_RATE` | `1` | API, worker | The share of error events sent, 0 to 1. |
| `SENTRY_TRACES_SAMPLE_RATE` | `0` | API, worker | Performance tracing, 0 to 1. Off by default. |
| `SENTRY_WEB_DSN` | — | API | The `bilo-web` project DSN, handed to the browser at runtime by `GET /api/v1/client-config`, so one web build serves every environment. Without it the web loads no Sentry code. |
| `SENTRY_WEB_TRACES_SAMPLE_RATE` | `0` | API | Browser tracing, 0 to 1, handed to the web with the DSN. |
| `SLOW_REQUEST_MS` | `1000` | API | OPS-07: a request slower than this (1 to 60,000 ms) writes one `warn` line "slow request" with `requestId`, `method`, `route` (the pattern), `status`, `durationMs` and `userId`. |
| `SLOW_QUERY_MS` | `500` | API, worker | OPS-07: a database statement slower than this (1 to 60,000 ms) writes one `warn` line "slow query" with `requestId` or `job`, `durationMs` and the statement cut to 500 characters, with its placeholders and never its values. |

## Commands

| Command | What it does |
|---|---|
| `pnpm dev` | Runs the API from source and restarts it on changes. |
| `pnpm dev:worker` | Runs the worker from source and restarts it on changes. |
| `pnpm build` | Compiles `src/` to `dist/` with `tsc`. |
| `pnpm start` / `pnpm start:worker` | Runs the compiled API or worker (`dist/main.js`, `dist/worker.js`). |
| `pnpm lint` | Biome lint and format check. |
| `pnpm format` | Applies Biome formatting and safe fixes. |
| `pnpm typecheck` | Type-checks sources, tests and configs. |
| `pnpm test` | Runs every test: unit, HTTP and integration (needs Docker). |
| `pnpm test:unit` | Fast tests without Docker: unit and HTTP. |
| `pnpm test:integration` | Integration tests against PostgreSQL 18 and Redis 8 in Testcontainers. |
| `pnpm db:generate` | Generates a migration from the Drizzle schema (`--custom --name=<name>` for hand-written SQL). |
| `pnpm db:migrate` | Applies pending migrations with `DATABASE_MIGRATION_URL`. |
| `pnpm cli <command>` | Command-line tasks: `bootstrap`, `user:set-password`, `db:seed`, `email:test`, `mfa:*`, `privacy:export` (see below). |
| `pnpm openapi` | Writes `openapi.json` from the code (no server, database or Redis needed). |
| `pnpm openapi:check` | Fails if the committed `openapi.json` differs from the code. |
| `pnpm permission-matrix` | Writes `docs/permission-matrix.md` (OPS-05): the role × permission table and every route's access rule. |
| `pnpm permission-matrix:check` | Fails if the committed matrix differs from the code (CI runs it, and an HTTP test checks it too). |

In a container, without dev dependencies, run migrations with `node dist/db/migrate.js` and the CLI
with `node dist/cli/main.js <command>`.

## Command-line tasks

The CLI (`src/cli/`) connects with the runtime role (`DATABASE_URL`) after the migrations have run.
Every change it makes is audited with `actor_type = 'cli'`. Passwords are asked twice on the terminal
(without echo), or read from standard input with `--password-stdin`; they are never accepted as
arguments and never logged. They must have at least 10 characters and must not be on the bundled
common-password list (SecLists, MIT licence: `src/iam/passwords/common-passwords.LICENSE.txt`).

| Command | What it does |
|---|---|
| `pnpm cli bootstrap --email <email> --name "<full name>" [--group-name "<name>"] [--reset-password] [--password-stdin]` | Creates the first Group Super Admin. Idempotent: run again with another email to add one; an existing user only gets the role, and the password changes only with `--reset-password` (which revokes the user's sessions). The group name changes only with `--group-name`. All steps run in one transaction. |
| `pnpm cli user:set-password --email <email> [--password-stdin]` | Break-glass password reset for operators. Revokes the user's sessions and unused account tokens. |
| `pnpm cli db:seed` | Development demo data, idempotent. Refuses to run when `NODE_ENV=production`. |
| `pnpm cli mfa:reset --email <email> --reason "<text>"` | Resets a user's two-step verification like `POST /api/v1/group/users/{id}/mfa/reset` (the secret and recovery codes are deleted, every session is revoked, `user · mfa_reset` audited with the reason): the way back when the only Group Super Admin loses their phone and codes. Needs Redis (the user's email is queued). |
| `pnpm cli mfa:rotate-key` | Re-encrypts every TOTP secret with `MFA_ENCRYPTION_KEY`, opening old rows with `MFA_ENCRYPTION_KEY_PREVIOUS`; audited as `user_mfa · rotate_key`. Exits with 1 when a secret opens with neither key (reset those users). |
| `pnpm cli privacy:export --email <email> --out <file>` | UU PDP access request (OPS-05): writes one person's data across companies as JSON (profile, 2FA state without secrets, active sessions, notifications, and per company the roles, employments and positions, attendance consents, events and days, leave requests and ledger, and the approval actions they took, plus the audit entries where they are the actor or the entity). Companies are found through the person's own rows in the self context and read in their tenant contexts. The file is created with mode 0600 and never overwrites one; its contents are never logged. Audited as `user · privacy_export`. |
| `pnpm cli mfa:code --email <email>` | Prints the current two-step verification code of an account with 2FA (the seeded admins use the development secret), so local admins can sign in without an authenticator app. Reads only. Refuses to run when `NODE_ENV=production`. |
| `pnpm cli storage:setup` | Sets the bucket's CORS rule (`PutBucketCors`): `PUT` and `GET` from `APP_ORIGIN`, so browsers can upload and download with presigned URLs. Idempotent; run it after the migrations and after changing `APP_ORIGIN`. Plain S3 API only. |
| `pnpm cli leave:reconcile [--company <code>]` | Runs the leave ledger reconciliation (LEV-03) for one or every company, prints the counts and errors, and exits with 1 when any error exists. |
| `pnpm cli push:vapid-keys` | Prints a new VAPID key pair (`WEB_PUSH_VAPID_PUBLIC_KEY=…`, `WEB_PUSH_VAPID_PRIVATE_KEY=…`). Needs no database. Rotating the keys makes every device subscribe again at its next start. |
| `pnpm cli email:test --to <email>` | Queues the `email_test` template on the `email` queue and waits up to 30 seconds for the worker to send it. It goes through the same queue, renderer and SMTP transport as every email, but is tried once (no retries), so a wrong SMTP setting fails at once. Needs Redis and a running worker. |

Seed data: the group ("Duta Firza Group"); the Group Super Admin `admin@example.test`; the companies
DF, DF18 and DFT (DFT's parent is DF; timezones Asia/Jakarta, Asia/Jakarta, Asia/Makassar; the legal
and display names are placeholders until the owner supplies the real ones);
`df18.admin@example.test`, Company Admin of DF18 and HR Admin of DF; and, per company, departments,
job levels, positions and work locations with fourteen employments (DF 5, DF18 4, DFT 5) and their
managers. `rina.wijaya@example.test` is employed by both DF and DF18. `siti.rahayu@example.test`
(DF) shows her phone in the directory (also set by re-running the seed on an earlier database).
Sample holidays (ATT-01) for the current year, named "… (contoh)" (no official list ships with the
code): five group holidays and "Ulang Tahun DF (contoh)" for DF. Every company has the default
schedule "Reguler"; DF also has "Fleksibel" (flexible, 8 hours, latest start 10:00), assigned to
Dewi Lestari and Rina Wijaya from the first day of the current month. Andi Pratama, Budi Santoso
and Dewi Lestari (DF) have accepted the location notice and have clock events on the five working
days before the seed ran; Siti Rahayu has no consent and no event, to try the first clock-in. DF's
attendance start date is its earliest seeded event, and the seed computes every company's daily rows
(the seeded days are `present`, other DF employees `absent` on working days). Rina Wijaya (DF) has
one clock-in without a clock-out on the last working day (ATT-11) and a pending correction adding
it (ATT-12).
Employees sign in as
`<first>.<last>@example.test` (for example `andi.pratama@example.test`, manager of DF operations),
except `wahyu.saputra@example.test` and `lina.marlina@example.test` of DFT, who have no password yet:
invite them (IAM-03) and activate through the link in Mailpit.

```bash
printf '%s\n' "$ADMIN_PASSWORD" | pnpm cli bootstrap --email admin@dutafirza.example --name "Ayu Lestari" --password-stdin
```

## Endpoints

| Path | Purpose |
|---|---|
| `GET /api/health` | Liveness. Always `200 {"status":"ok"}` while the process runs. Checks nothing. |
| `GET /api/health/ready` | Readiness. `select 1` as `erp_app` and Redis `PING`. `200` with per-check results, or `503` problem+json with the same `checks`. |
| `GET /api/health/worker` | Public worker probe (OPS-04), unlogged and `no-store`: `200 { status: 'ok', lastHeartbeatSeconds }` when a worker heartbeat is at most 90 seconds old, else `503 WORKER_DOWN` with `lastHeartbeatSeconds` (null without any). Not part of readiness. |
| `GET /api/v1/client-config` | Public (OPS-04), `Cache-Control: public, max-age=300`: `{ environment, sentry: { dsn, tracesSampleRate } \| null }`, the browser's monitoring configuration. |
| `GET /api/v1/group/system-status` | "Status sistem" (OPS-04, `platform.system_status.read` from a group role): the database, Redis, storage and SMTP, the worker, every queue (counts, oldest waiting job, last five failures with scrubbed reasons) and scheduled job (schedule, last run, next run, overdue), versions and integrations. Always `200`; each check times out after 2 seconds; cached 10 seconds in `erp:status:cache`. |
| `POST /api/v1/feedback` | OPS-06, session only, no company: `{ category, message, attachmentFileId?, context: { route, appVersion, appRelease?, companyId?, viewport, displayMode, language, timezone, online, requestId?, errorEventId? } }` (strict; the route is a path without query or fragment) → `201 { id }`. The user agent comes from the header; the company is kept only when the user can open it. Every active Group Super Admin except the reporter gets `feedback.received`. `422 FEEDBACK_ATTACHMENT_INVALID` (not your completed `feedback_attachment` upload from the last hour, or already attached), `429 RATE_LIMITED` with `Retry-After` (more than 5 an hour or 20 a day, `erp:feedback:user:<id>:hour/day`). |
| `GET /api/v1/me/feedback` | OPS-06, session only: your items, newest first, `{ id, category, status, excerpt (first line), createdAt, resolvedAt }`; never the internal note. |
| `GET /api/v1/group/feedback`, `GET .../summary`, `GET .../{id}` | OPS-06, `platform.feedback.read` (group): the inbox (`?status=new,in_review&category=&companyId=&from=&to=&limit=&cursor=`; a reversed range or one over a year is `422 VALIDATION_FAILED`), `{ new, inReview }`, and the detail with the reporter's email, the parsed device and a presigned screenshot URL (5 minutes). |
| `PATCH /api/v1/group/feedback/{id}` | OPS-06, `platform.feedback.manage`: `{ status?, adminNote? }`; `resolvedAt` follows `done`; the first time an item becomes `done` its reporter gets `feedback.resolved`. Audited with the status change and `adminNoteChanged`, never the note or the message. |
| `POST /api/v1/auth/login` | Public. `{ email, password }` → `200 { user }` and the `erp_session` cookie; `401 INVALID_CREDENTIALS`, `403 ACCOUNT_DISABLED`, `429 TOO_MANY_ATTEMPTS` (with `Retry-After`), `503` when Redis is down. |
| `POST /api/v1/auth/logout` | Revokes the current session and clears the cookie → `204`. |
| `POST /api/v1/auth/password-reset/request` | Public (IAM-02). `{ email }` → always `202` with no body; the worker emails a 30-minute link `<APP_ORIGIN>/reset-password#token=…` to an active account. 3 requests per email and 20 per IP per hour are queued; more still answer `202`. `503` when Redis is down. |
| `POST /api/v1/auth/password-reset/confirm` | Public (IAM-02). `{ token, newPassword }` → `204`: sets the password, uses the token, revokes every session and clears the cookie. `422 TOKEN_INVALID`, `422 PASSWORD_POLICY_VIOLATED`. |
| `POST /api/v1/auth/activation/check` | Public (IAM-03). `{ token }` → `{ email, companyName }` only; `422 TOKEN_INVALID`. |
| `POST /api/v1/auth/activation` | Public (IAM-03). `{ token, password }` → `200 { user, company: { id, code } }` and the `erp_session` cookie: sets the password, accepts the invitation in its company and signs in. `422 TOKEN_INVALID`, `422 PASSWORD_POLICY_VIOLATED` (`password`). |
| `/api/v1/invitations` | Tenant (IAM-03, `iam.invitation.manage`): `POST` `{ userIds }` (≤ 100) → `{ sent, notified, skipped: [{ userId, reason }] }` (reasons `not_member`, `account_disabled`, `already_invited`, `rate_limited`); `GET` (`?status=&userId=&limit=&cursor=`, newest first); `POST /{id}/resend` (`409 INVITATION_NOT_PENDING`, `ACCOUNT_ALREADY_ACTIVE`, `USER_DISABLED`, `ALREADY_INVITED`; `429 RATE_LIMITED`); `POST /{id}/revoke` (`409 INVITATION_NOT_PENDING`). |
| `GET /api/v1/me` | The signed-in user (`user` with `phone`, a presigned `avatarUrl` and `showPhoneInDirectory`), group roles and permissions, `defaultCompanyId` and companies (with `logoUrl`). A stored default company the user can no longer open is returned as `null` and cleared in the same request (audited as `user · update`, `metadata.reason = default_company_unavailable`). |
| `GET /api/v1/me/companies` | Session only (PPL-02). `{ data: [{ company: { id, code, displayName, brandColor, logoUrl }, roles, isDefault, employment, endedEmployments }] }`: the companies of `/me`, with the active employment summary and the ended ones ("Riwayat"). The self context finds the companies with employments; each summary is read in that company's tenant context after the membership check. |
| `GET /api/v1/me/sessions` | Session only (IAM-04). The user's active sessions `{ id, device: { label, browser, os, kind }, ip, createdAt, lastSeenAt, current }`, the current one first, then by last activity. The device comes from the stored user agent (`src/iam/sessions/user-agent.ts`, no dependency). |
| `POST /api/v1/me/sessions/{id}/revoke` | Session only (IAM-04) → `204` (`revoked_by_user`, audited as `session · revoke`). `422 CURRENT_SESSION` for the current one; `404` for an unknown, revoked or expired session or one of another user. |
| `POST /api/v1/me/sessions/revoke-others` | Session only (IAM-04): revokes every other session → `{ revoked }`. |
| `PUT /api/v1/me/default-company` | Session only (PPL-02). `{ companyId \| null }` → `204`; only a company of `/me` (`422 COMPANY_NOT_AVAILABLE`). Audited as `user · update` (`defaultCompanyId`). |
| `PATCH /api/v1/me` | Session only (PPL-05). `{ fullName?, phone?, locale?, avatarFileId?, showPhoneInDirectory? }` (at least one) → the same `user` object as `GET /me`. The phone is normalized to E.164 (`null` clears it); `avatarFileId` must be a completed `avatar` upload of the same user that no account uses (`422 FILE_NOT_FOUND`), `null` removes the photo, and a replaced or removed photo is soft-deleted. Audited as `user · update` with the diff. |
| `POST /api/v1/files/uploads` | Session (PLT-02). `{ purpose, fileName, mimeType, sizeBytes, companyId? }` → `201 { uploadId, url, headers, expiresAt }`: a presigned `PUT` (10 minutes) to `tmp/<uploadId>`. The right depends on the purpose: `group_logo` needs `org.group_settings.update`, `company_logo` `org.company.update` (group roles) and `companyId`, `attachment` membership of `companyId`, `avatar` and `feedback_attachment` (OPS-06) a session. `422 FILE_TYPE_NOT_ALLOWED`, `FILE_TOO_LARGE`, `COMPANY_REQUIRED`, `COMPANY_NOT_FOUND`; `503 STORAGE_UNAVAILABLE`. |
| `POST /api/v1/files/uploads/{uploadId}/complete` | Session. Checks the stored size and magic number, moves the object to its final key, inserts the `files` row and audits it → `201 { id, url }`. `404 UPLOAD_NOT_FOUND` (unknown, expired after 15 minutes, or not yours), `422 UPLOAD_INCOMPLETE`, `422 FILE_CONTENT_MISMATCH` (the object is deleted). |
| `GET /api/v1/files/{id}/url` | Session. A presigned `GET` (5 minutes) with the original name: shared images for anyone signed in, company files for those who can open the company; `404` otherwise. |
| `POST /api/v1/me/password` | Session only (IAM-02). `{ currentPassword, newPassword }` → `204`; every other session is revoked. `422 CURRENT_PASSWORD_INVALID`, `422 PASSWORD_POLICY_VIOLATED`; after `LOGIN_MAX_FAILURES_PER_EMAIL` wrong current passwords within `LOGIN_FAILURE_WINDOW_MINUTES`, `429 TOO_MANY_ATTEMPTS` (with `Retry-After`) for `LOGIN_LOCKOUT_MINUTES`, audited as `user · password_change_locked`; `503` when Redis is down. |
| `GET /api/v1/branding` | Public. `{ groupName, logoUrl, defaultLocale }` for the login page (`logoUrl` presigned, 5 minutes). |
| `GET`, `PATCH /api/v1/group/settings` | Group name, default timezone and language, and `logoFileId` (a `group_logo` upload, or `null`; the previous logo is soft-deleted; `422 FILE_NOT_FOUND`) (`org.group_settings.read` / `.update`). |
| `/api/v1/group/companies` | Company management (ORG-02): list, create, `GET`/`PATCH /{id}` (`logoFileId`: a `company_logo` upload of that company, or `null`; responses carry `logoFileId` and a presigned `logoUrl`), `POST /{id}/archive` (`{ confirmCode }`), `POST /{id}/unarchive`, and `GET`/`POST /{id}/admins`, `DELETE /{id}/admins/{userId}`. |
| `GET /api/v1/group/users` | Search users by name or email, with `status` and `lastLoginAt`; `?status=active\|disabled` (`iam.user.read`). |
| `GET /api/v1/group/users/{id}` | IAM-04 (`iam.user.read`): status, last login, group roles, companies (roles and the active employment, read per company in its tenant context over the companies the caller can open) and active sessions. |
| `POST /api/v1/group/users/{id}/sessions/revoke` | IAM-04 (`iam.user.manage`): revokes every session (`revoked_by_admin`) → `{ revoked }`, audited as `user · sessions_revoked` with the count. |
| `POST /api/v1/group/users/{id}/disable`, `/enable` | IAM-04 (`iam.user.manage`) → the user detail. Disable: status `disabled`, every session revoked (`user_disabled`), unused reset and activation tokens revoked, audited as `user · disable`; `422 CANNOT_DISABLE_SELF`, `422 LAST_SUPER_ADMIN` (the last active Group Super Admin). Enable restores nothing (`user · enable`). |
| `GET /api/v1/company` | Tenant: the active company's profile (`org.company.read`). |
| `GET`, `PATCH /api/v1/company-settings` | Tenant: `{ workWeek, timezone, defaultLocale }` (`org.company_settings.read` / `.update`). The timezone is stored on the company; `422 WORK_WEEK_EMPTY`. |
| `/api/v1/work-locations` | Tenant (ORG-04): list (`?query=&includeArchived=&limit=&cursor=`), create, `GET`/`PATCH /{id}`, `POST /{id}/archive`, `POST /{id}/restore` (`org.work_location.read` / `.manage`). `422 WORK_LOCATION_CODE_TAKEN`. |
| `/api/v1/departments` | Tenant (ORG-05): flat list with `parentId` (`?includeArchived=`), create, `PATCH /{id}` (rename, move), `POST /{id}/archive`, `POST /{id}/restore` (`org.department.read` / `.manage`; the implicit `employee` role reads the tree for the directory's department filter). `422 DEPARTMENT_CODE_TAKEN`, `DEPARTMENT_PARENT_CYCLE`; `409 DEPARTMENT_IN_USE` with `activeChildren` and `activeEmployees`. |
| `/api/v1/job-levels`, `/api/v1/positions` | Tenant (ORG-06): job levels sorted by rank (`?includeArchived=`) and positions (`?departmentId=&query=&includeArchived=&limit=&cursor=`): list, create, `PATCH /{id}`, `POST /{id}/archive`, `POST /{id}/restore` (`org.position.read` / `.manage`). `422 JOB_LEVEL_NAME_TAKEN`, `POSITION_CODE_TAKEN`; `409 POSITION_IN_USE`, `JOB_LEVEL_IN_USE`. |
| `/api/v1/employees` | Tenant (PPL-01): list (`?query=&status=&departmentId=&employmentType=&managerEmployeeId=&accountStatus=&limit=&cursor=`; `managerEmployeeId` lists direct reports; each employee has `accountStatus` and its latest `invitation`), create (links an existing account by email: `linkedExistingAccount`), `POST /email-lookup` (`{ email }` → `{ status: new \| existing_account \| already_active, fullName? }` before saving; never other companies), `GET`/`PATCH /{id}`, `POST /{id}/positions`, `POST /{id}/positions/{employeePositionId}/end`, `POST /{id}/end` (`people.employee.read` / `.manage`). |
| `GET /api/v1/directory` | Tenant (PPL-03, `people.directory.read`: employee, Company Admin, HR Admin): active employees as public cards (`employeeId`, `fullName`, `avatarUrl`, `primaryPosition`, `department`), `?query=&departmentId=&workLocationId=&limit=&cursor=`, ordered by name; `query` matches the name, the primary position title and the department name (`ILIKE`). |
| `GET /api/v1/directory/{employeeId}` | Tenant (PPL-03): the profile with email, positions, department path, work location, manager and direct reports; `phone` only when the person shows it (absent otherwise); `employment` only for the person, a manager above them (10 levels, recursive query) or a holder of `people.employee.read` (`null` otherwise). Ended employees: `200` with `status: ended` for `people.employee.read`, `404` for everyone else. |
| `GET /api/v1/me/team` | Tenant (PPL-03): `?include=direct\|all` → the caller's active reports (card plus `isDirect`, `employmentType`, `contractEndDate`), down to 10 levels; empty without an employment or reports. |
| `/api/v1/employee-imports` | Tenant (PPL-04, `people.employee.manage`): `GET /template?format=xlsx\|csv` (XLSX with a "Petunjuk" sheet of the company's codes and the accepted labels; CSV with the header and an example row); `POST` `{ fileId }` (a completed `import` upload) → `201` with status `validating` (`409 IMPORT_IN_PROGRESS` while another import validates or imports; an older `validated` one is cancelled); `GET` (newest first), `GET /{id}` (status, counts, `processedRows`; poll while `validating` or `importing`), `GET /{id}/rows?status=&limit=&cursor=` (row errors are `{ field, code }`), `POST /{id}/confirm` `{ sendInvitations }` (`409 IMPORT_NOT_VALIDATED`, `IMPORT_NO_VALID_ROWS`), `POST /{id}/cancel` (`409 IMPORT_NOT_CANCELLABLE`), `GET /{id}/error-report` (UTF-8 CSV with a BOM: the original columns plus `kesalahan`, written as `<column>: <message>` pairs joined by `; ` in the caller's language from the typed `id`/`en` dictionary in `src/people/imports/import-messages.ts`; formula-like cells prefixed with `'`). A failed file has `errorCode` `IMPORT_FILE_INVALID`, `IMPORT_MISSING_COLUMNS` (`errorDetail.missingColumns`), `IMPORT_EMPTY`, `IMPORT_TOO_MANY_ROWS` or `IMPORT_FAILED`; a validating or importing import without progress (`updated_at`) for 30 minutes is failed with `IMPORT_STALLED` (audited `fail` by the system) when the company starts a new import or the import is read. Cancel works while `validating` or `validated`. |
| `/api/v1/group/holidays` | ATT-01 (`attendance.national_holiday.manage`, group): `GET ?year=&includeArchived=` → `{ year, data }` (the year defaults to the current one in the group timezone); `POST` `{ name, type: national \| collective_leave, startDate, endDate? }` → `201 { data }` (one row per date, all or nothing); `PATCH /{id}` `{ name?, date?, type? }`; `POST /{id}/archive`, `/restore`. Written in the group context only. `422 HOLIDAY_DUPLICATE` (`meta.dates`), `HOLIDAY_RANGE_TOO_LONG` (over 31 days), `HOLIDAY_RANGE_INVALID`; `409 HOLIDAY_ALREADY_ARCHIVED`, `HOLIDAY_NOT_ARCHIVED`. |
| `/api/v1/holidays` | Tenant (ATT-01, `attendance.holiday.read`: employee, Company Admin, HR Admin; `.manage`: Company Admin, HR Admin): `GET ?year=&includeArchived=` → `{ year, data: [{ id, date, name, type, scope, observed, exclusionReason, archivedAt }] }` (the effective calendar; `includeArchived` adds archived company holidays); `POST` `{ name, startDate, endDate? }`; `PATCH /{id}`, `POST /{id}/archive`, `/restore` (company holidays only, `404` for group rows); `PUT /{id}/observance` `{ observed, reason? }` → `204` (group holidays only; `false` stores a `holiday_exclusions` row). |
| `/api/v1/work-schedules` | Tenant (ATT-02, `attendance.schedule.read` / `.manage`: Company Admin, HR Admin): `GET ?includeArchived=` (the default first, with `assignedEmployeeCount`), `POST`, `GET`/`PATCH /{id}`, `POST /{id}/archive`, `/restore`, `/make-default`; `GET /{id}/assignments?status=current\|upcoming\|ended&limit=&cursor=`; `POST /{id}/assignments` `{ employeeIds (≤ 200), effectiveFrom }` → `{ assigned: [employeeId], failed: [{ employeeId, code }] }` (`EMPLOYEE_NOT_FOUND`, `SCHEDULE_BEFORE_JOIN`, `EMPLOYMENT_ENDED`). `days` has seven entries keyed `1`–`7` (`{ working, start, end, requiredMinutes, latestStart }`). Every company starts with the default "Reguler" (fixed, its work week, 08:00–17:00, 60-minute break); the default's working days and the company work week change together. `422 SCHEDULE_TIME_INVALID` (per day), `SCHEDULE_NO_WORKING_DAY`, `SCHEDULE_CODE_TAKEN`, `SCHEDULE_IS_DEFAULT`, `SCHEDULE_IN_USE`, `SCHEDULE_ARCHIVED`; `409 SCHEDULE_ALREADY_ARCHIVED`, `SCHEDULE_NOT_ARCHIVED`. |
| `POST /api/v1/employee-schedules/{id}/end` | Tenant (ATT-02, `attendance.schedule.manage`): `{ effectiveTo }`; `422 SCHEDULE_END_INVALID` before the start or overlapping the next assignment. |
| `GET /api/v1/employees/{id}/schedule`, `/schedules` | Tenant (ATT-02, `attendance.schedule.read`): the schedule in force `?date=` (default: today in the employee's attendance timezone) with its `source` (`assignment` or `default`), and the assignment history, newest first. |
| `GET`, `PATCH /api/v1/attendance-policy` | Tenant (ATT-03, `attendance.policy.read` / `.update`: Company Admin, HR Admin): `{ requireLocation, locationMode: record \| flag, flaggedArrangements, noteRequiredWhenFlagged, accuracyThresholdM (10–1000), clockInEarlyMinutes (0–720 or null), maxShiftHours (4–24), allowOffline, offlineMaxAgeHours (1–168), locationRetentionDays (90–1825), clockOutReminderMinutes (15–480 or null: no reminders, ATT-11), attendanceStartDate, correctionWindowDays (1–60, ATT-12), correctionMonthlyLimit (1–31 or null: no limit), updatedAt }`. One row per company, created with it (defaults: `true`, `flag`, `[office]`, `false`, 100, 120, 16, `true`, 72, 365, 60, 7, null); `GET` falls back to the defaults (`updatedAt: null`). `422 LOCATION_MODE_NOT_AVAILABLE` for `enforce`. |
| `GET /api/v1/me/attendance/today` | Tenant, session only (ATT-04): `{ serverTime, localDate, timezone, schedule \| null, holiday \| null, expectedToWork, state: not_clocked_in \| clocked_in \| clocked_out, openEvent \| null, events, policy: { requireLocation, accuracyThresholdM, noteRequiredWhenFlagged, locationMode, locationRetentionDays, allowOffline, offlineMaxAgeHours }, consent: { required, version }, incompleteDays: [{ date }] }`. While a clock-in is open, `localDate` is its attendance day. `incompleteDays` (ATT-11) lists the incomplete days from 7 days before today up to today, for the "no clock-out" notice. `403 NOT_AN_EMPLOYEE` without an active employment (the web hides the card). |
| `GET /api/v1/me/attendance/events` | Tenant, session only (ATT-04): `?from=&to=` (attendance days, default today, at most 31 days) → own events with coordinates, oldest first. `422 DATE_RANGE_INVALID`, `DATE_RANGE_TOO_LONG`. |
| `POST /api/v1/attendance/consent` | Tenant (ATT-04, `attendance.event.create`, implicit `employee` role): `{ version }` → `204`, once per version (`422 CONSENT_VERSION_INVALID`). |
| `POST /api/v1/attendance/events` | Tenant (ATT-04, `attendance.event.create`): header `Idempotency-Key` (1–128 visible ASCII), `{ kind: in \| out, location: { latitude, longitude, accuracyM } \| null, note?, deviceTime }` → `201 { event, today }`, or `200` with the original event for the same key and payload. Server time, the attendance day and timezone (the assigned work location's, else the company's; a clock-out keeps its clock-in's day), the nearest active location (haversine), `distanceM`, `withinLocation` and the flags `outside_location`, `low_accuracy`, `no_location`. Errors: `403 NOT_AN_EMPLOYEE`; `409 IDEMPOTENCY_KEY_REUSED`, `CONSENT_REQUIRED`, `ALREADY_CLOCKED_IN`, `NOT_CLOCKED_IN`, `DAILY_EVENT_LIMIT` (20 per day); `422 IDEMPOTENCY_KEY_REQUIRED`, `EMPLOYMENT_NOT_STARTED` (`joinDate`), `LOCATION_REQUIRED`, `CLOCK_IN_TOO_EARLY` (`opensAt`), `NOTE_REQUIRED` (`flags`). Audit entries carry `{ kind, source, withinLocation, flags }` (offline: plus `delayMinutes`), never coordinates. ATT-06: `source: offline` with `clockOffsetMs` (±24 h; ignored online) stores the event at `deviceTime + clockOffsetMs` with the `offline` flag, checks the alternation against the events around that time, and needs no note; `422 OFFLINE_NOT_ALLOWED`, `OFFLINE_EVENT_TOO_OLD` (`offlineMaxAgeHours`), `DEVICE_TIME_INVALID` (more than 5 minutes ahead); `409 OFFLINE_EVENT_CONFLICT`. |
| `GET /api/v1/me/attendance/days` | Tenant, session only (ATT-08): `?month=YYYY-MM` (default: the current month in the attendance timezone) → `{ month, timezone, attendanceStartDate, employment: { joinDate, endDate }, summary: { presentDays, lateDays, lateMinutes, earlyOutDays, absentDays, incompleteDays, workedMinutes, holidayDays }, days }`. The days inside the employment from the start date (earlier ones only with events), oldest first; future and uncomputed days have `status: null` and only the plan (`expected`, `workingDay`, `holiday`, `schedule`). The summary counts the month up to today. `403 NOT_AN_EMPLOYEE` without an employment here. |
| `GET /api/v1/me/attendance/days/{date}` | Tenant, session only (ATT-08): `{ day, events }` with the caller's own coordinates; `404` outside the employment. |
| `GET /api/v1/attendance/team` | Tenant (ATT-09; the data scope is checked by the service): `?date=&scope=direct\|all\|company&departmentId=&status=&q=` → `{ date, timezone, scope, counts: { present, late, pending, absent, incomplete, off }, people: [{ employee, status, expected, firstInAt, lastOutAt, lateMinutes, earlyOutMinutes, place, flags }] }`. `direct` and `all` (ten levels) are the caller's reports, resolved per request (PPL-03); `company` needs `attendance.record.read` (Company Admin, HR Admin; `403 FORBIDDEN` otherwise). The default scope is `direct` for managers, else `company` with the permission. `date` defaults to today in the company's default timezone, returned as `timezone` (also on the map). `status` filters the people, not the counts; days without a row have `status: null` and are not counted. `place` is the day's latest event without coordinates. |
| `GET /api/v1/attendance/team/map` | Tenant (ATT-09): `?date=&scope=&departmentId=` → `{ date, timezone, scope, markers: [{ employee, event }], withoutLocation, locations }`: each person's latest event of the date, with coordinates or listed apart (none sent, or anonymized), and the active work locations. Showing others' coordinates writes `attendance_location · view` (`{ view, date, employeeIds }`, never coordinates), at most once per viewer, person and date a day (a Redis key with a 24-hour TTL, written only once the audit entry has committed). |
| `GET /api/v1/attendance/employees/{id}/days` and `/{date}` | Tenant (ATT-09): the ATT-08 month and day of the caller, one of their reports (ten levels), or, with `attendance.record.read`, anyone in the company; `404` outside that scope. Opening another person's day with coordinates is audited as on the map (`view: day`). |
| `GET /api/v1/attendance/reports/recap`, `/daily`, `/events` | Tenant (ATT-10, `attendance.report.read`: Company Admin, HR Admin): `?from&to` (recap at most 3 calendar months, daily and events 31 days; `422 DATE_RANGE_INVALID`, `DATE_RANGE_TOO_LONG`) `&departmentId&workLocationId&employmentType&workArrangement&q` (name or employee number), daily `&status`, events `&flags=a,b` (any of them), `&limit` (default 50, at most 100) `&cursor` → `{ data, nextCursor }`, ordered by name. Recap: one row per employee employed in the period with `expectedDays` (up to today), `presentDays` (present, open, incomplete), late, early-out and short days and minutes, `absentDays`, `incompleteDays`, `holidayDays`, `onLeaveDays`, `workedMinutes` and `flaggedEvents { outsideLocation, offline, lowAccuracy }`. Daily: one row per computed day (ATT-07) with the schedule snapshot and the places of the first in and last out (no coordinates). Events: one row per clock event with coordinates until anonymized; showing others' coordinates writes `attendance_location · view` (`view: report`) once per viewer and company day. Codes stay untranslated. |
| `GET /api/v1/attendance/reports/{view}/export` | Tenant (ATT-10, `attendance.report.export`): the same filters plus `format=xlsx\|csv` → the file (`Content-Disposition`, for example `absensi-rekap-DF-2026-12.xlsx`; `attendance-recap-…` in English), headers and labels in the caller's `users.locale`. CSV is UTF-8 with a BOM and prefixes formula-like text with `'`; XLSX uses typed string, number and date cells. More than 100,000 rows: `422 EXPORT_TOO_LARGE` (`rowCount`, `maxRows`). Audited as `attendance_report · export` with the view, the filters given, the format and the row count. |
| `POST /api/v1/attendance/employees/{id}/days/{date}/clock-out` | Tenant (ATT-11, `attendance.event.manage`: Company Admin, HR Admin): `{ time: "HH:mm", reason (10–500) }` → `201 { event, day }`. On an `incomplete` day, adds an `out` event with `source: hr`, the `manual` flag, the reason as its note, no location and the HR user as `created_by`, then recomputes the day. The time is local on the attendance day (before the clock-in: the next date) and must be within `maxShiftHours` of the clock-in, before the next event and not in the future. `409 DAY_NOT_INCOMPLETE`, `DAILY_EVENT_LIMIT`; `422 CLOCK_OUT_TIME_INVALID` (field `time`); `404` for an employee of another company. Audited as `attendance_event · create` with the source and the reason. |
| `/api/v1/attendance/corrections` | Tenant (ATT-12): `POST /preview` `{ date, changes }` → `{ date, timezone, before, after, errors }` and `POST` (header `Idempotency-Key`; `{ date, changes, reason, attachmentFileId? }` → `201` the detail, `200` on a replay) need `attendance.correction.create` (implicit `employee` role); `changes` are 1–6 items `{ action: add, kind, time, nextDay }` or `{ action: void, eventId }`. The submission goes through the approval engine (`attendance_correction`); approving voids events (`attendance_event_voids`) and adds `source: correction` events, then recomputes the day. `GET /{id}` and `/{id}/attachment` for the requester, the approvers and `attendance.record.read` (`404` otherwise); `POST /{id}/withdraw`; `GET` (`attendance.record.read`: `?status=&from=&to=` ≤ 3 months `&departmentId=&q=&limit=&cursor=`). `GET /api/v1/me/attendance/corrections` (`?status=&month=`). `POST /api/v1/attendance/employees/{id}/days/{date}/corrections` (`attendance.event.manage`, `{ changes, hrNote }`) applies one at once. Errors: `422 CORRECTION_DATE_OUT_OF_WINDOW` (`earliestDate`), `CORRECTION_LIMIT_REACHED` (`limit`), `CORRECTION_NO_CHANGES`, `CORRECTION_EVENT_INVALID` (`eventId`), `CORRECTION_SEQUENCE_INVALID` (one `errors[]` entry per problem); `409 CORRECTION_PENDING_EXISTS` (`correctionId`), `CORRECTION_NOT_PENDING`, `CORRECTION_CONFLICT` (on approval). Voided events count nowhere: the views list them with `voided: true`. |
| `POST /api/v1/geocoding/reverse` | Tenant (ATT-05, `org.work_location.manage`): `{ latitude, longitude }` → `{ address \| null }`, a suggestion for the work location form, through the company's `geocode_cache`. 30 a minute per user (`429 RATE_LIMITED` with `Retry-After`); `503 GEOCODING_UNAVAILABLE` with the provider `none` or when the provider fails. |
| `POST /api/v1/attendance/days/recompute` | Tenant (ATT-07, `attendance.day.recompute`: Company Admin, HR Admin): `{ employeeIds? (≤ 200; all when absent), from, to (≤ 93 days) }` → `202 { from, to, employeeCount }`, queued on `attendance-days` and audited as `attendance_day · recompute`. `422 DATE_RANGE_INVALID`, `DATE_RANGE_TOO_LONG`, `EMPLOYEE_NOT_FOUND`. The attendance policy also carries `attendanceStartDate` (not in the future, `422 ATTENDANCE_START_DATE_INVALID`; moving it recomputes the days in between, at most 93 days back). |
| `GET /api/v1/me/employment` | Tenant, session only: the signed-in user's own employee record in the active company. |
| `GET /api/v1/roles` | Tenant: the company roles and their permissions (`iam.role.read`). |
| `GET /api/v1/audit-logs`, `GET .../{id}` | Tenant: the company audit log (`platform.audit_log.read`), newest first; `?from=&to=&actorUserId=&entityType=&action=&limit=&cursor=`. |
| `GET /api/v1/group/audit-logs`, `GET .../{id}` | The group audit log (group role with `platform.audit_log.read`); the same filters plus `companyId` (an ID or `none`). |
| `GET`, `POST /api/v1/role-assignments`, `DELETE .../{id}` | Tenant: people with company roles; assign to members only (`422 USER_NOT_MEMBER`); `409 LAST_COMPANY_ADMIN` unless a Group Super Admin removes it. |
| `GET`, `POST /api/v1/group/role-assignments`, `DELETE .../{id}` | Group role holders (`iam.group_role_assignment.manage`). `409 LAST_SUPER_ADMIN`, `409 ROLE_ALREADY_ASSIGNED`, `422 USER_NOT_FOUND`. |
| `/api/docs` | Swagger UI. |
| `/api/docs/openapi.json` | The OpenAPI document. |

Business endpoints live under `/api/v1/...`: declare `@Controller({ path: 'employees', version: '1' })`.

### Authentication

Every endpoint requires a session unless it is marked `@Public()` (health, branding, login and its
second step, the password reset and account activation). The
global guards run in order: `OriginGuard` (state-changing requests must send `Origin: APP_ORIGIN`, or
`Sec-Fetch-Site: same-origin` without an `Origin`), then `AuthGuard` (the `erp_session` cookie must
match an active session of an active user; `401 UNAUTHENTICATED` otherwise). Sessions slide their
expiry at most once per five minutes, up to `SESSION_MAX_DAYS`. Passwords are argon2id with the OWASP
parameters (`@node-rs/argon2`) and are rehashed on login when the parameters change. The worker
deletes sessions that ended more than 30 days ago (`iam.sessions.purge`, daily at 03:00 Jakarta time),
deletes account tokens used, revoked or expired more than 30 days ago (`iam.tokens.purge`, 03:15;
invitations keep their history with `activation_token_id` set to null)
closes employments whose end date has passed (`people.employments.close`, daily at 00:00 in each
company timezone: one schedule per timezone, one tenant transaction per company), and runs the
employee imports (PPL-04) on the `people-imports` queue: `people.import.validate` and
`people.import.commit` (tenant context, progress in `processed_rows`, retried when they run before
the request that queued them has committed) and the daily `people.import.cleanup` (03:00 Jakarta
time: imports older than 30 days and their rows are deleted, their files soft-deleted). On the
`attendance` queue it removes the location data of clock events past each company's retention
(`attendance.location.anonymize`, ATT-04): hourly, each run handles the companies whose local hour
is 02, in batches of 500, with one `attendance_policy · anonymize` audit entry (the count) per
company that changed, so a second run changes nothing. The same queue runs the hourly `attendance.geocode.sweep` (ATT-05:
the companies at local 03:00 re-queue unresolved events of the last 7 days, delete cache rows older
than 90 days and audit `attendance_event · geocode` with the counts). Every 15 minutes it runs
`attendance.clockout.remind` (ATT-11): for companies with `clockOutReminderMinutes` set, each `open`
day past its expected end (the fixed schedule's end; the first clock-in plus the required minutes
and the break on flexible days; the first clock-in plus 9 hours on days off and holidays) plus the
delay gets one `attendance.clock_out_reminder` notification (PLT-04: in the app, by push and by
email with the `attendance_clock_out_reminder` template) and `attendance_days.clock_out_reminded_at`;
disabled accounts get none. The `notifications` queue (PLT-04) delivers notifications after their
transaction commits: `notification.deliver` (the person's settings, language and status; the email on
the `email` queue, one `notification.push` per active subscription) and `notification.push` (one
encrypted Web Push through the `PushSender` adapter, 5 attempts with backoff from 1 minute honouring
`Retry-After`; `404`, `410` and `403` delete the subscription), plus the daily `notifications.purge`
(03:30 Jakarta time: notifications older than 180 days, in the group context, and subscriptions of
ended sessions). The `approvals` queue (APR-01) runs the hourly `approvals.remind` (the companies at
local 08:00: one `approval.reminder` per approver with steps waiting over 24 hours) and
`approvals.assignees.verify` (local 01:00: steps whose approver left, and instances without one),
and `approvals.user.disabled` (queued after an account is disabled: its pending steps move on in
every company). The `leave` queue (LEV-03) runs hourly `leave.accrual.tick` (companies at local
00:00: close ended leave years with carry-over and expiry, expire carried days, grant what is due;
idempotent by key), `leave.expiry.warn` (local 08:00) and `leave.reconcile` (local 03:00, or one
company on demand); LEV-08 adds the opening-balance imports `leave.imports.validate` and
`leave.imports.commit` (queued as the last step of the request's transaction, retried until it has
committed, failed with `IMPORT_FAILED` after the last attempt; the commit runs as the confirming
user) and the daily `leave.imports.cleanup` (03:30 Jakarta time: imports older than 30 days and
their files; the ledger rows stay). The `attendance-geocode` queue
fills the `address` of clock events outside every work location (`attendance.geocode`, a BullMQ
limiter of `GEOCODER_RATE_PER_SECOND` across workers, 5 attempts with backoff from 2 minutes). On the
`attendance-days` queue (ATT-07) it
computes the daily rows: `day.compute` after each clock event, `day.range` after holiday, past
assignment, employment date and start date changes or a recompute request, and the hourly `day.tick`
(one run per active company: today's row for every active employee, then earlier `pending` and
`open` rows, so closed days become `absent` and stale clock-ins `incomplete`).
When calling the API with curl, send `-H 'Origin: http://localhost:5173'` on `POST`, `PATCH` and
`DELETE`.

**Two-step verification (OPS-05, ADR 0016).** A user with active 2FA gets no session from
`POST /api/v1/auth/login`: the answer is `200 { status: 'mfa_required', methods, expiresAt }` (a
plain sign-in answers `{ status: 'signed_in', user }`) and the 5-minute challenge cookie `erp_mfa`
(`HttpOnly`, `SameSite=Strict`, `Path=/api/v1/auth/mfa`; the token is stored hashed in Redis under
`erp:mfa:challenge:<sha256>`). `POST /api/v1/auth/mfa/verify` takes `{ code }` (the 6-digit TOTP
code) or `{ recoveryCode }` with that cookie and creates the session with `sessions.mfa_verified_at`
and `mfa_method`. TOTP (`src/iam/mfa/totp.ts`) is RFC 6238 on `node:crypto` (HMAC-SHA-1, 6 digits,
30 seconds, one step of drift either way, constant-time comparison); the accepted step is stored in
`user_mfa.last_used_step` with a conditional update, so a code works once. Secrets are sealed with
AES-256-GCM (`SecretBox`, the user ID as additional authenticated data, `key_id` naming the key);
recovery codes (ten, Crockford base32, `XXXXX-XXXXX`) are argon2id hashes in `user_recovery_codes`,
single use. Wrong codes: 5 end a challenge (`401 MFA_CHALLENGE_INVALID`); 5 for one user within
`LOGIN_FAILURE_WINDOW_MINUTES` lock the second factor for `LOGIN_LOCKOUT_MINUTES`
(`429 TOO_MANY_ATTEMPTS`, `user · mfa_locked`, and the `account.security` notification); each counts
toward `LOGIN_MAX_FAILURES_PER_IP`. Without Redis the step answers `503`. A recovery code sign-in
notifies the user with the codes left. **Who must use it** (`MfaRequirement`, computed per request,
never stored): any group role assignment, or `company_admin` or `hr_admin` in any company (active or
archived, read across companies in the self context). While `MFA_ENFORCE_FOR_ADMINS` is on, such a
user without 2FA is restricted by `AuthGuard` to the setup allowlist (`@MfaSetupAllowed()`:
`getMe`, `logout`, `getMyMfa`, `startMfaSetup`, `confirmMfaSetup`; public routes need nothing) and
every other route answers `403 MFA_SETUP_REQUIRED`; the role lookup runs only for users without 2FA.
`/api/v1/me/mfa` (state; `totp/setup` with the QR code from `qrcode-generator` as an SVG data URL,
15 minutes, 10 per hour; `totp/confirm`, which returns ten recovery codes once, marks the session
`setup` and revokes the user's other sessions as `mfa_enabled`; `recovery-codes`; `disable`, refused
with `409 MFA_REQUIRED_FOR_ROLE`) follows the recent sign-in rule: the password
(`currentPassword`) is needed unless the session signed in less than 10 minutes ago
(`CURRENT_PASSWORD_REQUIRED`, `CURRENT_PASSWORD_INVALID`, the password change throttle's counter).
`POST /api/v1/group/users/{id}/mfa/reset` (`iam.user_mfa.reset`, a reason of 5 to 500 characters)
deletes another user's factors and revokes every session (`mfa_reset`); `/me` has `mfa`, and the
group user list and detail show each user's 2FA state (`?mfa=required_missing`). The daily
`iam.sessions.purge` also deletes setups left pending for more than a day. The `account.security` notification type (category `account`,
in the app and by email) has `emailLocked`: its email cannot be turned off
(`422 NOTIFICATION_EMAIL_LOCKED`), and the settings report `email.locked: true`.

**Passwords (IAM-02).** The policy (`src/iam/passwords/password-policy.ts`) needs at least 10
characters, refuses the bundled common passwords and the account's own email; API errors are
`422 PASSWORD_POLICY_VIOLATED` with one `errors[]` entry per problem (`too_short`, `too_long`,
`too_common`, `same_as_email`). Account tokens (`user_tokens`, group-scoped) are 256-bit random values
sent only by email and stored as SHA-256 hashes; they are single use, and issuing one revokes the
user's earlier unused tokens of the same purpose. A reset request only counts the request in Redis and
queues `iam.password_reset.request`; the worker looks the email up, issues the token, audits
`user · password_reset_requested` and queues the `password_reset` email, so the API's answer and its
timing never depend on whether the account exists. Any password set (reset, change, the CLI) revokes
the user's unused reset and activation tokens; a reset also activates an account that never had a
password.

**Invitations (IAM-03).** `invitations` is a tenant table with `tenant_isolation` and the read-only
`self_read` policy. HR invites members of the company (employees or company-role holders): an account
without a password gets a 7-day `activation` token and the `invitation_activate` email
(`<APP_ORIGIN>/activate#token=…`, status `sent`); an account with a password gets the
`invitation_added` email (status `notified`). Emails are queued as the last step of the request's
tenant transaction, in the recipient's locale, with the company's display name. At most 5 invitation
emails per person per day (Redis). Activation is public, by token, and needs no bypass: the token
gives the user, the self context (`withSelf({ userId })`) finds the invitation of that token and so
its company, and the invitation is accepted and the session created in that company's tenant
context. `accountStatus` on employees is derived in this order: `disabled` (the account is
disabled, IAM-04), `active` (a password is set),
`invited` (the latest invitation here is pending), `expired`, `not_invited`. The worker marks expired
invitations daily (`iam.invitations.expire`, 01:00 Jakarta time, one tenant transaction per company).

### Permissions

The permission catalog and the system roles live in code (`src/iam/access/permission-catalog.ts`).
At startup the API syncs the `permissions`, `roles` and `role_permissions` tables to it under an
advisory lock (retrying in the background while PostgreSQL is down), deprecates removed codes, and
audits each change as `permission_catalog · sync`. Endpoints declare `@RequirePermission('<code>')`;
the global `PermissionGuard` checks it after authentication. Outside a tenant, only group roles count;
`group_super_admin` holds every permission. Inside a tenant (ORG-03), a company permission may also
come from a company role in the active company. A test (`test/http/route-access.http.spec.ts`) fails
when a route is neither public, nor permission-guarded, nor on the short session-only list.
`docs/permission-matrix.md` is generated from the catalog and the route decorators
(`pnpm permission-matrix`) for the permission review (OPS-05); CI fails when it is stale, so every
access change shows in the PR diff. `test/integration/api/permission-review.int.spec.ts` checks that
an employee-only user gets `403 FORBIDDEN` on every route that needs a permission employees lack.

**Security headers (OPS-05).** One Fastify `onSend` hook (`src/common/http/security-headers.ts`)
gives every `/api` response, problems included, `X-Content-Type-Options: nosniff`,
`X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none';
base-uri 'none'` (not on Swagger UI, which needs its scripts), `Referrer-Policy: no-referrer`,
`Cross-Origin-Resource-Policy: same-origin`, and `Cache-Control: no-store` unless the handler set
its own. Swagger UI and the OpenAPI JSON at `/api/docs` are off in production unless
`API_DOCS_ENABLED=true`. The web's headers and CSP are Caddy's (`infra/caddy/security.caddy`).

Lists use cursor pagination: `?limit=` (1 to 100, default 20) and `?cursor=`, answering
`{ data, nextCursor }`; a bad cursor is `422 INVALID_CURSOR`.

### Tenant context

Tenant endpoints carry `@TenantScoped()` (and `x-tenant-scoped: true` in OpenAPI). They need the
`X-Company-Id` header with the ID of a company the user can open: a company role there, an active
employment (PPL-01, which adds the implicit `employee` role), or a group role granting
`org.company.access_any`. The global `TenantGuard` runs
after authentication and answers `403 TENANT_REQUIRED` (no header), `403 TENANT_FORBIDDEN` (malformed,
unknown or not allowed: the same answer, so existence never leaks) or `403 COMPANY_ARCHIVED` (a member
of an archived company; super admins still get in). A super admin who is not a member writes one
`tenant · access` audit entry per session, company and local day (deduplicated in Redis). The handler
then runs inside one `withTenant(companyId)` transaction, so every query it makes is under RLS for that
company. `GET /api/v1/me` lists the companies the user can open, with their roles and effective
permissions there, read through `withSelf()`.

## API contract (OpenAPI)

`openapi.json` at the repository root is the API contract ([ADR 0007](https://github.com/Duta-Firza/erp/blob/main/docs/adr/0007-openapi-driven-typed-client.md)).
`erp-web` generates its typed client and TanStack Query hooks from it with orval, reading
`../erp-api/openapi.json` inside the superproject.

**After any contract change** (a route, a zod request or response schema, a status code), run
`pnpm openapi` and commit the updated `openapi.json` in the same PR. `pnpm openapi:check` fails when
the file is stale, and CI runs it.

The generator (`src/openapi/`) keeps names stable for the client:

- Operation IDs are the controller method names (`getHealth`, `getHealthReady`), so method names must
  be unique across controllers.
- Schema components take their names from `.meta({ id: 'Name' })` on the zod schemas
  (`HealthResponse`, `ReadinessResponse`, `Problem`). nestjs-zod's `_Output` suffix is removed when
  the request and response shapes do not conflict.
- Every operation documents a `default` `application/problem+json` response with the `Problem`
  schema. Response schemas do not set `additionalProperties: false`, so adding a response field is
  not a breaking change; strict request schemas keep it.
- Keys are sorted, so the output is byte-for-byte reproducible. The document is OpenAPI 3.0:
  JSON Schema keywords that 3.0 does not allow (such as `propertyNames` from `z.record()`) are
  removed, and `test/http/openapi.http.spec.ts` validates the generated and the committed document
  with `@apidevtools/swagger-parser`.

## Conventions

- **Errors.** Every error response is RFC 9457 `application/problem+json` with `type`, `title`,
  `status`, `code`, `detail`, `instance`, `requestId` and, for validation, `errors[]`. Throw
  `ProblemException` with a stable `UPPER_SNAKE_CASE` code for expected errors. Validation failures
  are `422 VALIDATION_FAILED`. Anything unexpected is `500 INTERNAL_ERROR`, logged with its stack and
  returned without internals.
- **Validation.** Request and response shapes are zod schemas wrapped with `createZodDto`. Input
  schemas use `z.strictObject` so unknown fields are rejected. Responses use `@ZodResponse`, which
  strips undeclared fields.
- **Request IDs.** An incoming `X-Request-Id` is kept when it is at most 64 characters of
  `[A-Za-z0-9._-]`; otherwise the API generates a UUIDv7. It is echoed in the response header, added
  to every log line of the request and included in problem bodies.
- **Logging.** pino JSON lines, pretty in development. Authorization headers, cookies and
  password- or token-like fields are redacted. Request logs contain the path without the query string.
  Every line carries `env` and `release` (OPS-04), and request lines the signed-in user's `userId`.
  Logs never hold names, email addresses (only a hash), phone numbers, coordinates, bodies, query
  strings, cookies, tokens or notification texts. Drizzle puts a failed query's parameter values into
  its error message (`params: …`): the `err` serializer and a log hook strip them (and the `params`
  field) from every line, and the Sentry scrubber does the same. Slow requests and statements
  (OPS-07) are logged above `SLOW_REQUEST_MS` and `SLOW_QUERY_MS`: an `onResponse` hook
  (`src/logging/slow-request.ts`) and a wrapper on every pool client's `query`
  (`src/db/instrument-pool.ts`), which covers Drizzle, transactions and raw SQL alike.
  `test/integration/query-plans.int.spec.ts` seeds 500 employees with 90 days of attendance, runs the
  hot read paths (Today, my month, team today, my balances, the approvals inbox, notifications and
  the count, the audit log) and checks that no large table is scanned sequentially and that every
  statement runs in under 100 ms. `test/integration/log-hygiene.int.spec.ts` signs in,
  clocks in, requests and approves leave on the seeded data and checks every line of the API and the
  worker.
- **Database roles.** The app connects as `erp_app` (no `BYPASSRLS`, owns nothing). Migrations run as
  `erp_owner`. The pool and the Redis client connect lazily, so the API starts while they are down.
- **Shutdown.** On `SIGTERM` or `SIGINT` the API stops accepting requests and finishes in-flight
  ones, and the worker finishes its active jobs, before the connections close.

## Database and migrations

Schema files live in `src/db/schema/` and are re-exported from `src/db/schema/index.ts`. Drizzle uses
`casing: 'snake_case'`, so TypeScript keys in camelCase map to snake_case columns. Migrations live in
`migrations/`:

1. Change the schema, then run `pnpm db:generate` (or `pnpm db:generate --custom --name=<name>` for
   hand-written SQL such as RLS policies).
2. Review the generated SQL by hand. Tenant tables need `company_id`, `ENABLE` and `FORCE ROW LEVEL
   SECURITY` and a policy (see the superproject's `docs/01-architecture/multi-tenancy.md`).
3. Run `pnpm db:migrate`. An advisory lock keeps concurrent runs from racing.

Never edit a migration that has been applied anywhere. The baseline migration `0000_baseline.sql`
creates the `citext` extension.

### Database contexts and Row-Level Security

Every transaction runs in one of the four contexts of
[ADR 0009](https://github.com/Duta-Firza/erp/blob/main/docs/adr/0009-rls-session-contexts.md), opened
by `DbContext` (`src/db/db-context.ts`) with transaction-local settings:

| Helper | Settings | Sees |
|---|---|---|
| `transaction(fn)` | none | Group-scoped tables only. Tenant and mixed tables return nothing. |
| `withTenant(companyId, fn)` | `app.company_id`, `app.user_id` | Rows of that company. |
| `withSelf(fn)` | `app.user_id` | The signed-in user's own rows, read-only, on tables with a self policy. `withSelf(fn, { userId })` only for a user proven by an activation token (IAM-03). |
| `withGroupScope(fn)` | `app.scope = 'group'`, `app.user_id` | Every row of mixed platform tables (`audit_logs`). Only after a group permission check. |

Inside a transaction, `transaction()` and the helper for the same context join it; any other helper
throws. `db.executor` is the active transaction. Nothing outside `db-context.ts` calls `set_config`.

RLS lives in hand-written migrations (`pnpm db:generate --custom --name=<name>`). Policy names follow
a fixed convention, checked by `test/integration/rls-guard.int.spec.ts`:

| Policy | Command | Reads | Allowed on |
|---|---|---|---|
| `tenant_isolation` | ALL | `app.company_id` | tenant tables (`company_id NOT NULL`) |
| `tenant_read` | SELECT | `app.company_id` | any table with `company_id` |
| `self_read` | SELECT | `app.user_id` | tables with `company_id` and `user_id` |
| `group_read` | SELECT | `app.scope` | mixed platform tables (nullable `company_id`) |
| `tenant_or_group_insert` | INSERT | `app.company_id` (and `app.scope`) | mixed platform tables: group-level rows from any context, the current company's rows, any row in the group context |

### Employments across companies

`employees` has the tenant policy and the read-only `self_read` policy, so `/me` lists the user's own
employments across companies in the self context. The person-data edit rule (HR may change a
person's name and phone only while the account never signed in and has no other active employment)
needs to know about employments elsewhere without reading them: a trigger on `employees` keeps
`users.active_employment_count` (migration `0019`). The identity and organization cores learn about
employees through two lookups the people module registers itself with at startup:
`EmploymentDirectory` (membership, `/me`) and `EmployeeLookup` (in-use checks, department heads).

### Audit log

`AuditService.record()` (`src/platform/audit/`) writes one `audit_logs` row inside the caller's
transaction, with the actor, request ID, IP and user agent from the request context. Jobs record
`actor_type = 'system'` and the CLI `cli`. `diffChanges()` and `createdValues()` build `changes` and
replace passwords, hashes, tokens and secrets with `"[redacted]"`. `audit_logs` is append-only: the
migration revokes `UPDATE` and `DELETE` from `erp_app`. The viewers (`AuditLogService`) read the company log in the
tenant context and the group log in the group context, newest first with a cursor on
`(occurred_at, id)`. The range defaults to the last 30 days and may span at most 1 year
(`422 AUDIT_RANGE_INVALID` / `AUDIT_RANGE_TOO_LONG`), so queries stay on the indexes.

Company profile events (`company` · `create`, `update`, `archive`, `unarchive`) carry the company's
`company_id`, so its Company Admins see them in the company log: `CompaniesService` writes them in the
company's tenant context (a new company's ID is generated first). The group context may also insert
entries for any company (ADR 0009 amendment). Entries written before migration `0009` keep
`company_id` null.

## Transactional email

`EmailService.send({ template, to, locale, data, companyId? })` (`src/platform/email/`, PLT-03) checks
the data against the template and adds a job to the BullMQ `email` queue; the worker renders and
sends it over SMTP (nodemailer), so requests never wait for SMTP. Enqueue after the transaction that
triggered the email has committed. When Redis does not answer within 5 seconds, `send()` throws
`EmailQueueUnavailableError`.

- **Templates** are typed functions in `src/platform/email/templates/`, registered in
  `EMAIL_TEMPLATES`. Each has a zod schema for its data and writes `{ subject, heading, paragraphs,
  action?, notes? }` from its own typed `id` and `en` copy. The shared layout adds the group name
  (read from `group_settings` at send time), the greeting (`greeting()`) and the footer, escapes every
  value in the HTML part, and writes a plain-text part with the same content. Buttons and links use
  BILO Navy `#102D68`. Links come from `appUrl()`, which builds absolute URLs on `APP_ORIGIN` and
  puts secret tokens in the fragment.
- **Voice and product name** (BRD-01, BRD-02): Indonesian copy in emails, notifications and
  localized problem details uses the friendly professional voice: "kamu" and "-mu", "bisa" rather
  than "dapat", "sudah" rather than "telah", no "Silakan" or "Mohon", no emoji, and precise wording
  for approvals, balances, attendance and security
  ([voice-and-tone.md](https://github.com/Duta-Firza/erp/blob/main/docs/03-design/voice-and-tone.md)).
  English follows the same tone. Copy that names the product uses `PRODUCT_NAME` ("BILO") or
  `PRODUCT_FULL_NAME` ("BILO by Duta Firza") from `src/platform/branding/product.ts`, never the
  literal name. `src/platform/branding/voice.spec.ts` fails on "Anda", "Silakan" or "Mohon" anywhere
  in `src/`, and on the old name or private details in the rendered notifications and emails.
- **Retries:** 5 attempts with exponential backoff (after 2, 4, 8 and 16 minutes, 30 minutes in all).
  Completed jobs are removed. Before a job fails for good, its data is replaced with the template name
  and the recipient, so the failed job (kept 7 days) holds no token and no body. Logs never carry the
  body or the template data.
- **Logo:** when the group has a logo, the layout embeds it inline (`cid:group-logo`), read from
  storage at send time; without one, or if it cannot be read, emails show the group name only.
- **Local development:** run `pnpm dev:worker`; emails arrive in Mailpit (UI and API on
  `http://localhost:8025` by default). `pnpm cli email:test --to you@example.test` checks the setup.

## Monitoring

`src/monitoring/` (OPS-04, ADR 0015) keeps the platform observable without server access.

- **Worker heartbeat.** Every 30 seconds the worker writes `erp:worker:heartbeat:<host>:<pid>` (TTL
  10 minutes) with its start time, version, release, the queues it consumes and its own SMTP check
  (nodemailer `verify()`, every 5 minutes, 10-second timeout). A stopped worker removes its key; a
  crashed one expires. `GET /api/health/worker` and "Status sistem" read it: up within 90 seconds,
  late after, down without a key.
- **Scheduled job runs.** Every processor extends `MonitoredWorkerHost`, which hands the worker's
  `active`, `completed` and `failed` events to `JobMonitor`. A job created by a BullMQ job scheduler
  carries the scheduler's ID; each run is recorded in the hash `erp:jobs:runs` (one field per
  scheduler: `{ startedAt, finishedAt, status, durationMs }`), started on the first attempt and
  finished `ok`, or `failed` when the last attempt fails. A scheduled job is **overdue** when its last
  start is older than twice its interval, at most its interval plus two hours (2 hours for hourly
  jobs, 30 minutes for the 15-minute reminder, 26 hours for daily ones), once the worker has run one
  full interval.
- **Sentry** (ADR 0015, `@sentry/node`): `src/monitoring/instrument.ts` is the first import of
  `main.ts` and `worker.ts` and starts the SDK only when `SENTRY_DSN` is set; development has none.
  `dataCollection` collects nothing personal (no user info, cookies, bodies, query strings, headers but
  `user-agent` and `x-request-id`, database parameters, queue payloads or local variables), and every
  event, transaction and breadcrumb passes `scrub-event.ts`: the request keeps its method and path,
  the user is `{ id }`, URLs lose their query and fragment, messages, source lines and `extra` are
  masked, only allowlisted tags and runtime contexts stay, console breadcrumbs are dropped.
  `ProblemDetailsFilter` reports unexpected `5xx` errors only (never a `ProblemException` or a
  `4xx`) with the route pattern, `requestId`, `companyId`, `service` and the user ID. In the worker,
  `JobMonitor` reports a job that fails on its last attempt (tags `queue`, `job`, `attempts`, a
  fingerprint, no job data), worker `error` events at most once per 5 minutes per queue, and sends
  each scheduled run's cron check-ins (`in_progress`, then `ok` or `error`), upserting the monitor
  (slug from the scheduler ID, crontab and timezone, 5-minute margin, 10 or 30 minutes maximum
  runtime, alert after 2 or 1 failures).
- **"Status sistem"** (`SystemStatusService`): `select 1`, the server version and the latest applied
  migration (erp_app may read `drizzle.__drizzle_migrations`, migration `0059`), Redis `PING` and
  `INFO`, S3 `HeadBucket`, SMTP from the newest heartbeat, and the 12 BullMQ queues and their job
  schedulers through a dedicated, fail-fast Redis connection. Overall `down` when the database or
  Redis is down; `degraded` when storage or SMTP is down, the worker is not up, a job is overdue, a
  queue failed in the last 24 hours or a job has waited more than 15 minutes. Failure reasons are cut
  to their first line and 300 characters and masked (`src/monitoring/scrub-text.ts`: emails, phone
  numbers, coordinates, long tokens and `Bearer` values).

## Feedback

`src/platform/feedback/` (OPS-06): `feedback` is group-scoped (no `company_id`, no RLS; the active
company is context only, in `context_company_id`). The message and the internal note may hold personal
data, so they stay out of notifications, emails, logs and the audit log (`feedback · create` keeps the
category and whether a screenshot came along; `update` the status change and `adminNoteChanged`).
Notification types `feedback.received` (Group Super Admins; in-app and email, push off) and
`feedback.resolved` (the reporter; in-app only, deduplicated by the item) in the new `feedback`
category. The daily `platform.feedback.purge` (`system` queue, 04:00 Jakarta time, scheduled by
`SystemJobScheduler`) deletes items resolved more than 12 months ago and soft-deletes their
screenshots, with one `feedback · purge` audit entry per run.

## File storage

`src/platform/storage/` (PLT-02, ADR 0008): `ObjectStorage` talks to the S3-compatible store through
the plain S3 API only (AWS SDK v3, path-style, checksums only when required); `FilesService` owns the
`files` table. Browsers upload directly with a presigned `PUT` to `tmp/<uploadId>`; the completion
checks the stored size and first bytes (PNG, JPEG, WebP, PDF magic numbers) against the declared
type, copies the object to `company/<companyId>/<purpose>/<fileId>`, `shared/<purpose>/<fileId>` or
`group/<purpose>/<fileId>` (file names never appear in keys; downloads carry them in `Content-Disposition`) and inserts the row
in the right context. Upload intents live in Redis for 15 minutes.

- **Purposes:** `group_logo`, `company_logo`, `avatar` (PNG, JPEG or WebP, 2 MB), `attachment`
  (PDF, PNG or JPEG, 10 MB) and `import` (PPL-04: XLSX or CSV, 5 MB, upload and download need
  `people.employee.manage` in the company). `group_logo` and `avatar` are shared (no company).
  `feedback_attachment` (OPS-06: PNG, JPEG or WebP, 5 MB) has the `group` scope: no company, readable
  by its uploader (completed in the self context) and through the feedback inbox only; `GET
  /files/{id}/url` answers `404` for it, as for `request_attachment`. An XLSX must start with the ZIP
  signature; a CSV must be UTF-8 (a BOM is allowed) without NUL bytes.
- **Spreadsheets** (PPL-04, ADR 0011): `read-excel-file` reads XLSX and `write-excel-file` writes the
  template and the attendance exports (ATT-10); `csv-parse` reads CSV, and
  `src/common/export/csv-writer.ts` writes it (UTF-8 with a BOM, formula-like text prefixed with `'`). Before any XLSX is parsed, `src/people/imports/xlsx-guard.ts`
  checks the ZIP itself (no ZIP64 or encryption, at most 200 entries, a workbook) and inflates every
  entry with a hard limit of 50 MB in total, so a ZIP bomb is refused. Cell content is never logged.
- **`files` RLS** (mixed table): `tenant_isolation` (company rows), `shared_read` (the shared images
  only, any context), `self_read` (the uploader's own rows without a company), `group_read` (every
  row in the group context, OPS-06), `tenant_or_group_insert`, `shared_update` (rows without a company
  by their owner or in the group context; the group-context purge handles those rows only). Rows are never deleted: a replaced logo is soft-deleted, and the daily `files.cleanup`
  job (`storage` queue, 02:00 Jakarta time) purges the objects of files deleted 30 days ago
  (`purged_at`) and temporary uploads older than 24 hours.
- **Image URLs** (`logoUrl` on branding, group settings, companies and `/me` companies; `avatarUrl`
  on `/me`, login, employees and the directory) are presigned for 5 minutes and built from the file
  ID alone (the key is deterministic), so no `files` read is needed across tenants.
- **Profile photos** (PPL-05): `PATCH /me` attaches an `avatar` upload in the self context, so the
  owner can soft-delete the replaced photo through `shared_update`.
- **Local setup:** the Garage of the superproject's infra; put its keys in `.env` and run
  `pnpm cli storage:setup` once so the browser may upload from `APP_ORIGIN`.

## Tests

| Level | Location | Tooling |
|---|---|---|
| Unit | `src/**/*.spec.ts` | Vitest |
| HTTP | `test/http/` | Vitest + Fastify `inject` on the real application, with test-only routes in `test/support/probe.module.ts` |
| Integration | `test/integration/` | Vitest + Testcontainers (`postgres:18-alpine`, `redis:8-alpine`; `axllent/mailpit:v1.34.1` for email delivery; `dxflrs/garage:v2.6.0` for file storage) |

The integration setup (`test/integration/global-setup.ts`) creates `erp_owner` and `erp_app` the same
way as the superproject's `infra/postgres/init/10-erp-roles.sh` (mirrored in
`test/support/erp-roles.ts`; keep them in sync), then applies the migrations as the owner and copies
the result to a template database. Test files that change or count group-wide state call
`createIsolatedDatabase()` (`test/support/isolated-database.ts`) to get a fresh copy of their own.
The global RLS guard (`test/integration/rls-guard.int.spec.ts`) fails if any table in `public` with a
`company_id` column lacks enabled and forced Row-Level Security, or if a policy breaks the naming
convention. Every tenant table's tests call `expectTenantIsolation()`
(`test/support/tenant-isolation.ts`), which checks that company B and no context can neither read,
change, delete nor create company A's rows.

Tests that run the worker use `startTestWorker(redisDb)` (`test/support/worker.ts`) on a Redis
database of their own, so no other file's worker takes their jobs. Email tests start Mailpit with
`startMailpit()` (`test/support/mailpit.ts`) and read delivered messages through its HTTP API. Storage
tests start a single-node Garage with `startGarage()` (`test/support/garage.ts`).

## Continuous integration

`.github/workflows/ci.yml` runs on every pull request and on pushes to `main`, as one job named `ci`:
`pnpm install --frozen-lockfile`, `biome ci`, `pnpm typecheck`, `pnpm test` (Testcontainers uses the
runner's Docker), `pnpm build`, `pnpm openapi:check`, `pnpm permission-matrix:check` and
`pnpm audit --prod --audit-level high`. A newer
push to a pull request cancels its older run. A pull request merges only when `ci` is green.

Dependabot (`.github/dependabot.yml`) opens one grouped PR per week for npm minor and patch updates,
separate PRs for majors, and a monthly PR for GitHub Actions. NestJS, TypeScript and `@types/node`
majors are ignored until their blockers are gone (see the comments in the file).

## Layout

```
src/
  main.ts               API entrypoint
  worker.ts             worker entrypoint (no HTTP)
  app.module.ts         root module of the API
  worker.module.ts      root module of the worker
  bootstrap/            Fastify adapter, app configuration, createApp()
  config/               env schema, validation, ConfigModule (APP_ENV token)
  common/context/       request context (AsyncLocalStorage) and its interceptor
  common/http/          request IDs, the security headers hook
  common/problem/       problem+json schema, ProblemException, mapper, global filter
  common/lifecycle/     shutdown logging
  logging/              pino and nestjs-pino options
  common/auth/          @Public()
  db/                   DatabaseModule (pg pool as erp_app, Drizzle, DbContext), migrator, schema/
  iam/                  IamCoreModule (services), IamModule (HTTP: login, guards, /me, roles),
                        IamWorkerModule (session purge job); mfa/: two-step verification (TOTP,
                        the secret box, recovery codes, the QR code, enrollment and enforcement)
  org/                  OrgCoreModule (services), OrgModule (HTTP: branding, group settings,
                        companies, company settings, work locations, departments, positions)
  people/               PeopleCoreModule (employees, my companies, directory), PeopleModule (HTTP,
                        the import endpoints), PeopleWorkerModule (closing job, import jobs);
                        imports/: the PPL-04 import (columns, validation, ZIP guard, template)
  cli/                  `pnpm cli`: CliModule and one file per command (bootstrap,
                        user:set-password, db:seed, email:test, storage:setup, mfa:*, privacy:export)
  platform/             PlatformModule: audit log service and change-diff builder; email/:
                        EmailModule (EmailService, `email` queue), EmailWorkerModule (renderer,
                        SMTP transport, processor) and the templates; storage/: StorageModule
                        (ObjectStorage, FilesService), StorageWorkerModule (files.cleanup);
                        files/: FilesModule (upload and download endpoints)
  redis/                RedisModule (ioredis), URL parsing
  health/               /api/health, /api/health/ready and /api/health/worker
  monitoring/           OPS-04: MonitoringCoreModule (heartbeats, job runs in Redis), MonitoringModule
                        (client config, "Status sistem"), MonitoringWorkerModule (heartbeat,
                        JobMonitor, MonitoredWorkerHost), the scrubber and the status rules
  jobs/                 BullMQ connection (API, worker, and the CLI's email:test) and the system queue
  openapi/              OpenAPI document, normalization, Swagger UI, `pnpm openapi` emitter, the
                        permission matrix and `pnpm permission-matrix`
migrations/             SQL migrations generated by drizzle-kit
openapi.json            generated API contract (commit it after every contract change)
docs/permission-matrix.md  generated role × permission table and route access (OPS-05)
.github/                CI workflow and Dependabot configuration
test/
  http/                 HTTP tests
  integration/          Testcontainers tests and global setup
  support/              test helpers (zip.ts builds ZIP archives and ZIP bombs)
  fixtures/             employee-import/contoh-impor.xlsx and .csv: example import files (DF seed
                        codes, one bad row, one linked account), reusable by erp-web
```
