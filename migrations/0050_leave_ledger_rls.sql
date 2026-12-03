-- LEV-03 / ADR 0009: leave_ledger and leave_reconciliation_runs are tenant tables. Hand-written:
-- drizzle-kit does not manage RLS, policies or grants.
--   leave_ledger               tenant_isolation (ALL). Append-only: erp_app may only read and
--                              insert, so a wrong entry is fixed by a new entry, never an edit.
--   leave_reconciliation_runs  tenant_isolation (ALL). erp_app updates a run when it finishes and
--                              deletes runs older than 90 days.

ALTER TABLE "leave_ledger" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_ledger" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_ledger"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE UPDATE, DELETE ON "leave_ledger" FROM erp_app;--> statement-breakpoint

ALTER TABLE "leave_reconciliation_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_reconciliation_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_reconciliation_runs"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);
