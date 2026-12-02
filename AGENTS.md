# Agent Rules — erp-api

This repository is the backend of the Duta Firza Group ERP. It is normally checked out as the
`erp-api/` submodule of the superproject [Duta-Firza/erp](https://github.com/Duta-Firza/erp).

**Read the superproject `AGENTS.md` first** (`../AGENTS.md` locally, or
[on GitHub](https://github.com/Duta-Firza/erp/blob/main/AGENTS.md)). Its rules apply here and win on
conflicts. Docs, specs, ADRs, progress and devlogs live in the superproject only.

## Status

API skeleton (FND-05): health endpoints, problem+json errors, request IDs, pino logging, config
validation, Drizzle with migrations, BullMQ worker, OpenAPI at `/api/docs`. No business tables yet.
CI arrives in FND-09. Setup, environment and conventions are in [README.md](README.md).

### Commands

| Command | Use |
|---|---|
| `pnpm dev` / `pnpm dev:worker` | Run the API or the worker from source, with restart on change. |
| `pnpm build`, `pnpm start`, `pnpm start:worker` | Compile to `dist/` and run the compiled API or worker. |
| `pnpm lint` / `pnpm format` | Biome check / apply formatting and safe fixes. |
| `pnpm typecheck` | `tsc --noEmit` over sources, tests and configs. |
| `pnpm test` | All tests. Integration tests need Docker (Testcontainers). |
| `pnpm test:unit` | Unit and HTTP tests only (no Docker). |
| `pnpm test:integration` | Integration tests only. |
| `pnpm db:generate` | Generate a migration (`--custom --name=<name>` for hand-written SQL). |
| `pnpm db:migrate` | Apply migrations as `erp_owner` (`DATABASE_MIGRATION_URL`). |

Before opening a PR, run `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm build`.

### Layout

| Path | Contents |
|---|---|
| `src/main.ts`, `src/worker.ts` | Entrypoints. Both validate the env before Nest starts. |
| `src/app.module.ts`, `src/worker.module.ts` | Root modules (`forRoot(env)`). Register new domain modules here. |
| `src/bootstrap/` | Fastify adapter, `configureApp()`, `createApp()`. Tests and scripts reuse them. |
| `src/config/` | zod env schema, `APP_ENV` token. Nothing else reads `process.env`. |
| `src/common/problem/` | `ProblemException`, the problem mapper and the global filter. |
| `src/common/http/` | Request ID handling (`X-Request-Id`, UUIDv7). |
| `src/db/` | `DatabaseModule` (`PG_POOL`, `DATABASE`), migrator, `schema/` barrel. |
| `src/redis/`, `src/jobs/` | ioredis client (`REDIS`), BullMQ connection and queues. |
| `src/health/`, `src/openapi/` | Health endpoints; OpenAPI document and Swagger UI. |
| `migrations/` | drizzle-kit SQL migrations and metadata. |
| `src/**/*.spec.ts`, `test/http/`, `test/integration/` | Unit, HTTP (`inject`) and integration (Testcontainers) tests. |

### Conventions for new code

- Routes: business controllers declare `@Controller({ path: '<resource>', version: '1' })`, which
  serves `/api/v1/<resource>`. Health stays unversioned.
- OpenAPI operation IDs are the controller method names, so method names must be unique across all
  controllers and read as client function names (`listEmployees`, `getEmployee`).
- Request DTOs use `z.strictObject(...)` with `createZodDto`. Responses use `@ZodResponse`. Shared
  schemas get `.meta({ id: 'Name' })` so they become named OpenAPI components.
- Expected errors: `throw new ProblemException({ status, code: 'UPPER_SNAKE_CASE', detail })`. Never put
  internals in `detail` or extension members.
- Logging: use Nest's `Logger` (`new Logger(MyService.name)`). It writes through pino and adds the
  request ID automatically.
- Use the `DATABASE` (Drizzle) and `PG_POOL` tokens only through the tenant transaction once ORG-03
  lands, except for group-scoped tables.
- Integration tests read service URLs with `inject('databaseUrl' | 'migrationDatabaseUrl' |
  'redisUrl')`. If `infra/postgres/init/10-erp-roles.sh` changes, update `test/support/erp-roles.ts`.

## Stack

| Concern | Choice |
|---|---|
| Runtime | Node.js 24 LTS, TypeScript (strict) |
| Framework | NestJS with the Fastify adapter, as a modular monolith |
| Database | PostgreSQL 18, Drizzle ORM, drizzle-kit migrations |
| Validation and contract | zod (`nestjs-zod`) → OpenAPI (`openapi.json`) |
| Jobs and cache | Redis + BullMQ (same codebase, worker mode) |
| Logging | pino with request IDs |
| Tests | Vitest, Testcontainers, Fastify `inject` |
| Lint/format | Biome |
| Package manager | pnpm |

## Backend rules

1. **Modules.** One Nest module per domain module (`iam`, `org`, `people`, `platform`, `attendance`,
   `approvals`, `leave`). Modules use each other's exported services, never each other's tables
   directly.
2. **Tenancy.** Tenant-scoped code runs only inside the tenant transaction provided by the tenant
   context. Every new tenant table needs `company_id`, forced RLS, a policy and an isolation test. See
   the superproject's `docs/01-architecture/multi-tenancy.md`.
3. **Endpoints.** Every endpoint has zod request and response schemas, a permission guard and
   problem+json errors. Regenerate `openapi.json` after any contract change.
4. **Migrations.** Generate them with drizzle-kit and review them by hand. Never edit a migration that has
   been applied anywhere. RLS DDL lives in migrations.
5. **Audit.** Every mutation writes an audit log entry.
6. **Time.** Store timestamps in UTC, and compute local dates with the employee's IANA timezone.
7. **Code hygiene.** No `any` and no `console.log` (use the logger). Never log passwords, tokens or
   secrets.
8. **Tests.** Follow the superproject's `docs/04-engineering/testing.md`.

## Commits

Use Conventional Commits with **no AI attribution**. The rule is enforced by `.githooks/commit-msg`. Run
`scripts/install-hooks.sh` from the superproject, or `git config core.hooksPath .githooks`.
