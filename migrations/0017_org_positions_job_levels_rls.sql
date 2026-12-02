-- ORG-06 / ADR 0009: job_levels and positions are tenant tables. Hand-written: drizzle-kit does not
-- manage RLS, policies or grants.
--   tenant_isolation  ALL, rows of the company in app.company_id (tenant context)
-- Master data is archived (archived_at), never deleted: erp_app may not delete rows.

ALTER TABLE "job_levels" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "job_levels" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "job_levels"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

REVOKE DELETE ON "job_levels" FROM erp_app;--> statement-breakpoint

ALTER TABLE "positions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "positions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "positions"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

REVOKE DELETE ON "positions" FROM erp_app;
