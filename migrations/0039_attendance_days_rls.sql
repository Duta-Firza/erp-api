-- ATT-07 / ADR 0009: attendance_days is a tenant table of derived rows. Hand-written: drizzle-kit
-- does not manage RLS, policies or data backfills.
--
-- 1. attendance_policies.attendance_start_date: existing companies start on the migration date in
--    their own timezone. attendance_policies has forced RLS (it applies to the owner too), so the
--    block sets each company's tenant setting (transaction-local) before updating its row.
-- 2. tenant_isolation (ALL) on attendance_days. erp_app keeps DELETE: recomputation removes rows of
--    dates outside the employment.

DO $$
DECLARE
  company record;
BEGIN
  FOR company IN SELECT id, default_timezone FROM companies ORDER BY id LOOP
    PERFORM set_config('app.company_id', company.id::text, true);
    UPDATE attendance_policies
      SET attendance_start_date = (now() AT TIME ZONE company.default_timezone)::date
      WHERE company_id = company.id;
  END LOOP;
  PERFORM set_config('app.company_id', '', true);
END;
$$;--> statement-breakpoint

ALTER TABLE "attendance_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attendance_days" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "attendance_days"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);
