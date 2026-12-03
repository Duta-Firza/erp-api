-- APR-01 / ADR 0009: the four approval tables are tenant tables. Hand-written: drizzle-kit does not
-- manage RLS, policies or grants. Policy names follow the convention in test/support/rls.ts:
--   approval_flows       tenant_isolation (ALL)
--   approval_instances   tenant_isolation (ALL)
--   approval_assignees   tenant_isolation (ALL) and self_read (SELECT, the person's own rows), so
--                        the company switcher counts a person's pending approvals in every company
--                        in one self-context query (APR-02). The rows hold IDs and statuses only.
--   approval_actions     tenant_isolation (ALL). Append-only: erp_app may only read and insert.
-- Instances and assignees are never deleted: they end in a final status.

ALTER TABLE "approval_flows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "approval_flows" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "approval_flows"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE "approval_instances" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "approval_instances" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "approval_instances"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE DELETE ON "approval_instances" FROM erp_app;--> statement-breakpoint

ALTER TABLE "approval_assignees" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "approval_assignees" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "approval_assignees"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
CREATE POLICY self_read ON "approval_assignees" FOR SELECT
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);--> statement-breakpoint
REVOKE DELETE ON "approval_assignees" FROM erp_app;--> statement-breakpoint

ALTER TABLE "approval_actions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "approval_actions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "approval_actions"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE UPDATE, DELETE ON "approval_actions" FROM erp_app;
