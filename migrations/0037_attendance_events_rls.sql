-- ATT-04 / ADR 0009: attendance_consents and attendance_events are tenant tables. Hand-written:
-- drizzle-kit does not manage RLS, policies or grants.
--   attendance_consents  tenant_isolation (ALL). A consent is never changed or withdrawn here:
--                        erp_app may only insert and read.
--   attendance_events    tenant_isolation (ALL). Append-only: erp_app may not delete rows, and may
--                        update only the columns that anonymization (ATT-04) and geocoding (ATT-05)
--                        change, so a clock event cannot be rewritten. Corrections are new records
--                        (ATT-12).

ALTER TABLE "attendance_consents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attendance_consents" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "attendance_consents"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

REVOKE UPDATE, DELETE ON "attendance_consents" FROM erp_app;--> statement-breakpoint

ALTER TABLE "attendance_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attendance_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "attendance_events"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

REVOKE UPDATE, DELETE ON "attendance_events" FROM erp_app;--> statement-breakpoint

GRANT UPDATE (latitude, longitude, accuracy_m, distance_m, device, address, address_resolved_at,
  anonymized_at) ON "attendance_events" TO erp_app;
