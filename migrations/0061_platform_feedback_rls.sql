-- OPS-06: feedback screenshots (purpose feedback_attachment) are files without a company in a new
-- `group` scope: readable by their uploader and in the group context (the feedback inbox), never as
-- a shared image. Hand-written; policy names follow the convention in test/support/rls.ts.
--   shared_read  SELECT, narrowed to the shared images (group logo, avatars)
--   self_read    SELECT, the uploader's own rows without a company (app.user_id), so an upload can
--                complete and be attached in the self context
--   group_read   SELECT, every row in the group context (app.scope = 'group')
-- Soft deletes by the purge use the existing shared_update policy in the group context. The feedback
-- table itself is group-scoped: no company_id and no RLS, guarded by the API.

DROP POLICY shared_read ON "files";--> statement-breakpoint

CREATE POLICY shared_read ON "files" FOR SELECT
  USING (company_id IS NULL AND purpose IN ('group_logo', 'avatar'));--> statement-breakpoint

CREATE POLICY self_read ON "files" FOR SELECT
  USING (company_id IS NULL
    AND owner_user_id = NULLIF(current_setting('app.user_id', true), '')::uuid);--> statement-breakpoint

CREATE POLICY group_read ON "files" FOR SELECT
  USING (current_setting('app.scope', true) = 'group');
