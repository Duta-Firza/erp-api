-- ATT-05 / ADR 0009: geocode_cache is a tenant table. Hand-written: drizzle-kit does not manage RLS
-- or policies.
--   tenant_isolation  ALL: one company's cached places never show up in another's.
-- erp_app keeps DELETE: the daily sweep removes rows older than 90 days.

ALTER TABLE "geocode_cache" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "geocode_cache" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "geocode_cache"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);
