-- LEV-08 / ADR 0009: leave_bulk_grants, leave_balance_imports and leave_balance_import_rows are
-- tenant tables. Hand-written: drizzle-kit does not manage RLS, policies or grants.
--   leave_bulk_grants          tenant_isolation (ALL). Written once with its ledger rows: erp_app
--                              may only read and insert.
--   leave_balance_imports      tenant_isolation (ALL). erp_app keeps UPDATE and DELETE: the jobs
--                              move an import through its statuses, and the daily cleanup deletes
--                              imports older than 30 days (their rows cascade) in each company's
--                              tenant context. The ledger rows they wrote stay.
--   leave_balance_import_rows  tenant_isolation (ALL).

ALTER TABLE "leave_bulk_grants" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_bulk_grants" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_bulk_grants"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE UPDATE, DELETE ON "leave_bulk_grants" FROM erp_app;--> statement-breakpoint

ALTER TABLE "leave_balance_imports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_balance_imports" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_balance_imports"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE "leave_balance_import_rows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_balance_import_rows" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_balance_import_rows"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);
