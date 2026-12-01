# Agent Rules — erp-api

This repository is the backend of the Duta Firza Group ERP. It is normally checked out as the
`erp-api/` submodule of the superproject [Duta-Firza/erp](https://github.com/Duta-Firza/erp).

**Read the superproject `AGENTS.md` first** (`../AGENTS.md` locally, or
[on GitHub](https://github.com/Duta-Firza/erp/blob/main/AGENTS.md)). Its rules apply here and win on
conflicts. Docs, specs, ADRs, progress and devlogs live in the superproject only.

## Status

Empty skeleton. The NestJS application, its commands and its CI are created in FND-05 and FND-09.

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
