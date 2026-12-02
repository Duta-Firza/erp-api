-- ORG-05 / ADR 0009: departments is a tenant table. Hand-written: drizzle-kit does not manage RLS,
-- policies or grants.
--   tenant_isolation  ALL, rows of the company in app.company_id (tenant context)
-- Master data is archived (archived_at), never deleted: erp_app may not delete rows.

ALTER TABLE "departments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "departments" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "departments"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

REVOKE DELETE ON "departments" FROM erp_app;
