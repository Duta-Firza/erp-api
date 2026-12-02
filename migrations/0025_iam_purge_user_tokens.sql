-- IAM-02/IAM-03: the daily iam.tokens.purge job deletes user_tokens used, revoked or expired more
-- than 30 days ago. Invitations keep their history: their activation_token_id becomes null when the
-- token is deleted (the FK cascade runs as the table owner, so RLS and the missing DELETE right of
-- erp_app on invitations do not apply). The check still ties notified to "no token, no expiry".
ALTER TABLE "invitations" DROP CONSTRAINT "invitations_token_consistency";--> statement-breakpoint
ALTER TABLE "invitations" DROP CONSTRAINT "invitations_activation_token_id_user_tokens_id_fk";
--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_activation_token_id_user_tokens_id_fk" FOREIGN KEY ("activation_token_id") REFERENCES "public"."user_tokens"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_token_consistency" CHECK (("invitations"."status" = 'notified') = ("invitations"."expires_at" is null) and ("invitations"."status" <> 'notified' or "invitations"."activation_token_id" is null));