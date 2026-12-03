-- PPL-04 / ADR 0009: employee_imports and employee_import_rows are tenant tables. Hand-written:
-- drizzle-kit does not manage RLS, policies or grants.
--   employee_imports      tenant_isolation (ALL)
--   employee_import_rows  tenant_isolation (ALL)
-- erp_app keeps DELETE: the daily cleanup deletes imports older than 30 days (their rows cascade)
-- in each company's tenant context.

ALTER TABLE "employee_imports" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "employee_imports" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "employee_imports"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

ALTER TABLE "employee_import_rows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "employee_import_rows" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "employee_import_rows"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);
