-- PLT-01 / ADR 0009: Row-Level Security and privileges for audit_logs, a mixed platform table.
-- Hand-written: drizzle-kit does not manage RLS, policies or grants.
--
-- Policy names follow the convention checked by test/integration/rls-guard.int.spec.ts:
--   tenant_read             SELECT, rows of the company in app.company_id (tenant context)
--   group_read              SELECT, every row when app.scope = 'group' (group context, mixed tables only)
--   tenant_or_group_insert  INSERT, group-level rows (company_id IS NULL) from any context, or rows of
--                           the current company
-- With no context set, no row is visible (the policies fail closed).

ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_read ON "audit_logs" FOR SELECT
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY group_read ON "audit_logs" FOR SELECT
  USING (current_setting('app.scope', true) = 'group');--> statement-breakpoint

CREATE POLICY tenant_or_group_insert ON "audit_logs" FOR INSERT
  WITH CHECK (company_id IS NULL
    OR company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

-- Append-only: the runtime role keeps SELECT and INSERT only. Nothing in the app can change or remove
-- an entry. (TRUNCATE was never granted: the default privileges grant SELECT, INSERT, UPDATE, DELETE.)
REVOKE UPDATE, DELETE ON "audit_logs" FROM erp_app;
