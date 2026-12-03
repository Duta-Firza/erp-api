-- ATT-02 / ADR 0009: work_schedules and employee_schedules are tenant tables. Hand-written:
-- drizzle-kit does not manage extensions, exclusion constraints, RLS, policies, grants or backfills.
--
-- 1. btree_gist (a trusted extension, so the database owner may create it) lets the exclusion
--    constraint compare company_id and employee_id with = next to the date range: an employee's
--    assignments never overlap. Ranges include both ends; a null effective_to is open-ended.
-- 2. Backfill: every existing company gets the default schedule "Reguler" (fixed, its work week,
--    08:00 to 17:00, a 60-minute break, no grace). company_settings has forced RLS, which applies to
--    the owner too, so the block opens each company's tenant setting (transaction-local) to read its
--    work week and insert the row; it runs again safely (companies with a default are skipped).
-- 3. tenant_isolation (ALL) on both tables. Schedules are archived, never deleted: erp_app may not
--    delete them. Assignments keep DELETE: a future assignment replaced by a new one is deleted
--    (ATT-02, `cancel`).

CREATE EXTENSION IF NOT EXISTS btree_gist;--> statement-breakpoint

ALTER TABLE "employee_schedules" ADD CONSTRAINT "employee_schedules_no_overlap"
  EXCLUDE USING gist (
    company_id WITH =,
    employee_id WITH =,
    daterange(effective_from, effective_to, '[]') WITH &&
  );--> statement-breakpoint

-- backfill:start
DO $$
DECLARE
  company record;
  week smallint[];
BEGIN
  FOR company IN SELECT id FROM companies ORDER BY id LOOP
    PERFORM set_config('app.company_id', company.id::text, true);
    IF NOT EXISTS (
      SELECT 1 FROM work_schedules WHERE company_id = company.id AND is_default
    ) THEN
      SELECT work_week INTO week FROM company_settings WHERE company_id = company.id;
      INSERT INTO work_schedules
        (company_id, code, name, type, days, break_minutes, late_grace_minutes,
         early_out_grace_minutes, is_default)
      SELECT company.id, 'REGULER', 'Reguler', 'fixed',
        jsonb_object_agg(
          day::text,
          CASE WHEN day = ANY (coalesce(week, '{1,2,3,4,5}'::smallint[]))
            THEN jsonb_build_object('working', true, 'start', '08:00', 'end', '17:00')
            ELSE jsonb_build_object('working', false, 'start', null, 'end', null)
          END
        ),
        60, 0, 0, true
      FROM generate_series(1, 7) AS day;
    END IF;
  END LOOP;
  PERFORM set_config('app.company_id', '', true);
END;
$$;--> statement-breakpoint
-- backfill:end

ALTER TABLE "work_schedules" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "work_schedules" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "work_schedules"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

REVOKE DELETE ON "work_schedules" FROM erp_app;--> statement-breakpoint

ALTER TABLE "employee_schedules" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "employee_schedules" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "employee_schedules"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);
