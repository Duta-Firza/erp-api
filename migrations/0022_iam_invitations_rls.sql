-- IAM-03 / ADR 0009: invitations is a tenant table. Hand-written: drizzle-kit does not manage RLS,
-- policies or grants.
--   tenant_isolation  ALL, rows of the company in app.company_id (tenant context)
--   self_read         SELECT, the user's own invitations in every company (self context), so an
--                     activation finds the company of its token without a cross-tenant bypass
-- Invitations are history: erp_app may not delete rows.

ALTER TABLE "invitations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "invitations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY tenant_isolation ON "invitations"
  USING (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid)
  WITH CHECK (company_id = NULLIF(current_setting('app.company_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY self_read ON "invitations" FOR SELECT
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);--> statement-breakpoint

REVOKE DELETE ON "invitations" FROM erp_app;
