-- ATT-12 / ADR 0009: attendance_corrections and attendance_event_voids are tenant tables, and the
-- view attendance_events_active hides voided clock events. Hand-written: drizzle-kit does not
-- manage RLS, policies, grants or views.
--   attendance_corrections   tenant_isolation (ALL); never deleted.
--   attendance_event_voids   tenant_isolation (ALL). Append-only: erp_app may only read and insert,
--                            so a void is final (a later correction adds the event back).
--   attendance_events_active attendance_events without the voided ones. security_invoker, so the
--                            reader's privileges and the RLS of both tables apply. erp_app may only
--                            read it. `e.*` is expanded when the view is created: a column added to
--                            attendance_events later needs CREATE OR REPLACE VIEW.

ALTER TABLE "attendance_corrections" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attendance_corrections" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "attendance_corrections"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE DELETE ON "attendance_corrections" FROM erp_app;--> statement-breakpoint

ALTER TABLE "attendance_event_voids" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attendance_event_voids" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tenant_isolation ON "attendance_event_voids"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint
REVOKE UPDATE, DELETE ON "attendance_event_voids" FROM erp_app;--> statement-breakpoint

CREATE VIEW "attendance_events_active" WITH (security_invoker = true) AS
  SELECT e.*
  FROM "attendance_events" e
  WHERE NOT EXISTS (
    SELECT 1
    FROM "attendance_event_voids" v
    WHERE v.company_id = e.company_id AND v.event_id = e.id
  );--> statement-breakpoint
REVOKE ALL ON "attendance_events_active" FROM erp_app;--> statement-breakpoint
GRANT SELECT ON "attendance_events_active" TO erp_app;
