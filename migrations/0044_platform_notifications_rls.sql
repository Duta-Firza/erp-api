-- PLT-04 / ADR 0009: notifications belong to a person, with an optional company_id (the company a
-- notification is about). The table has company_id, so RLS is enabled and forced. Hand-written:
-- drizzle-kit does not manage RLS, policies or grants. Policy names follow the convention in
-- test/support/rls.ts (self_update and group_purge are new names, PLT-04):
--   self_read               SELECT, the person's own rows (app.user_id)
--   self_update             UPDATE, the person's own rows; erp_app may update only read_at
--   tenant_or_group_insert  INSERT, account-level rows from any context, rows about the current
--                           company, or any row in the group context. A company context can create
--                           notifications about itself but never read them: there is no tenant
--                           read policy, and senders insert without RETURNING.
--   group_purge             DELETE, only in the group context (the 180-day retention job)
--   group_read              SELECT in the group context. PostgreSQL applies SELECT policies to the
--                           rows a DELETE ... WHERE reads, so the purge needs it. Only jobs enter
--                           the group context for notifications; no endpoint reads them there.
-- notification_preferences and push_subscriptions are group-scoped (no company_id, no RLS), like
-- sessions.

ALTER TABLE "notifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "notifications" FORCE ROW LEVEL SECURITY;--> statement-breakpoint

CREATE POLICY self_read ON "notifications" FOR SELECT
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY self_update ON "notifications" FOR UPDATE
  USING (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid)
  WITH CHECK (user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY tenant_or_group_insert ON "notifications" FOR INSERT
  WITH CHECK (company_id IS NULL
    OR company_id = NULLIF(current_setting('app.company_id', true), '')::uuid
    OR current_setting('app.scope', true) = 'group');--> statement-breakpoint

CREATE POLICY group_purge ON "notifications" FOR DELETE
  USING (current_setting('app.scope', true) = 'group');--> statement-breakpoint

CREATE POLICY group_read ON "notifications" FOR SELECT
  USING (current_setting('app.scope', true) = 'group');--> statement-breakpoint

REVOKE UPDATE ON "notifications" FROM erp_app;--> statement-breakpoint

GRANT UPDATE (read_at) ON "notifications" TO erp_app;
