CREATE TABLE "invitations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"email" "citext" NOT NULL,
	"status" text NOT NULL,
	"activation_token_id" uuid,
	"expires_at" timestamp with time zone,
	"invited_by" uuid,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "invitations_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "invitations_status" CHECK ("invitations"."status" in ('sent', 'accepted', 'notified', 'expired', 'revoked')),
	CONSTRAINT "invitations_token_consistency" CHECK (("invitations"."status" = 'notified') = ("invitations"."activation_token_id" is null) and ("invitations"."activation_token_id" is null) = ("invitations"."expires_at" is null)),
	CONSTRAINT "invitations_accepted_at" CHECK (("invitations"."status" = 'accepted') = ("invitations"."accepted_at" is not null)),
	CONSTRAINT "invitations_revoked_at" CHECK (("invitations"."status" = 'revoked') = ("invitations"."revoked_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_activation_token_id_user_tokens_id_fk" FOREIGN KEY ("activation_token_id") REFERENCES "public"."user_tokens"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invitations" ADD CONSTRAINT "invitations_invited_by_users_id_fk" FOREIGN KEY ("invited_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "invitations_company_user_sent_key" ON "invitations" USING btree ("company_id","user_id") WHERE "invitations"."status" = 'sent';--> statement-breakpoint
CREATE INDEX "invitations_company_user_sent_at_idx" ON "invitations" USING btree ("company_id","user_id","sent_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "invitations_company_sent_at_idx" ON "invitations" USING btree ("company_id","sent_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "invitations_user_id_idx" ON "invitations" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "invitations_activation_token_id_idx" ON "invitations" USING btree ("activation_token_id");