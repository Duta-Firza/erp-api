-- ATT-03 / ADR 0009: attendance_policies is a tenant table keyed by company_id. Hand-written:
-- drizzle-kit does not manage RLS, policies, grants or data backfills.
--
-- 1. Backfill one row with the defaults per existing company. The block sets each company's tenant
--    setting (transaction-local), so it works before and after RLS is enabled and runs again safely.
-- 2. tenant_isolation  ALL, the row of the company in app.company_id (tenant context).
-- 3. The row lives as long as its company (companies are never deleted): erp_app may not delete it.

-- backfill:start
DO $$
DECLARE
  company record;
BEGIN
  FOR company IN SELECT id FROM companies ORDER BY id LOOP
    PERFORM set_config('app.company_id', company.id::text, true);
    INSERT INTO attendance_policies (company_id) VALUES (company.id)
      ON CONFLICT (company_id) DO NOTHING;
  END LOOP;
  PERFORM set_config('app.company_id', '', true);
END;
$$;--> statement-breakpoint
-- backfill:end

ALTER TABLE "attendance_policies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attendance_policies" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "attendance_policies"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

REVOKE DELETE ON "attendance_policies" FROM erp_app;
