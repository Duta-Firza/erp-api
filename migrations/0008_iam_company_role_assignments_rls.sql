-- IAM-05 / ADR 0009: company_role_assignments is a tenant table. Hand-written: drizzle-kit does not
-- manage RLS or policies.
--   tenant_isolation  ALL, rows of the company in app.company_id (tenant context)
--   self_read         SELECT, the signed-in user's own rows in every company (self context), read-only
-- With no context set, no row is visible.

ALTER TABLE "company_role_assignments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "company_role_assignments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "company_role_assignments"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY self_read ON "company_role_assignments" FOR SELECT
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);
