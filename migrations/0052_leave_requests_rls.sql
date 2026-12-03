-- LEV-04 / LEV-05 / ADR 0009: leave_requests, leave_request_days and leave_cancellations are tenant
-- tables. Hand-written: drizzle-kit does not manage RLS, policies, grants, generated range columns
-- or exclusion constraints.
--   leave_requests       tenant_isolation (ALL); never deleted.
--   leave_request_days   tenant_isolation (ALL); never deleted. `slot` is [0,2) for a full day,
--                        [0,1) for the morning and [1,2) for the afternoon; the exclusion constraint
--                        (btree_gist, ATT-02) keeps two active days of an employee from sharing a
--                        slot on a date: a morning and an afternoon fit, a full day overlaps both.
--   leave_cancellations  tenant_isolation (ALL); never deleted.

ALTER TABLE "leave_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_requests" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_requests"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE DELETE ON "leave_requests" FROM erp_app;--> statement-breakpoint

ALTER TABLE "leave_request_days"
  ADD COLUMN "slot" int4range GENERATED ALWAYS AS (
    int4range(
      CASE WHEN portion = 'second_half' THEN 1 ELSE 0 END,
      CASE WHEN portion = 'first_half' THEN 1 ELSE 2 END
    )
  ) STORED;--> statement-breakpoint
ALTER TABLE "leave_request_days" ADD CONSTRAINT "leave_request_days_no_overlap"
  EXCLUDE USING gist (company_id WITH =, employee_id WITH =, date WITH =, slot WITH &&)
  WHERE (active);--> statement-breakpoint
ALTER TABLE "leave_request_days" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_request_days" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_request_days"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE DELETE ON "leave_request_days" FROM erp_app;--> statement-breakpoint

ALTER TABLE "leave_cancellations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_cancellations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "leave_cancellations"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE DELETE ON "leave_cancellations" FROM erp_app;
