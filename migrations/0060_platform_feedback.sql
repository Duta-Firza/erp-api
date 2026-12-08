CREATE TABLE "feedback" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"reporter_user_id" uuid NOT NULL,
	"category" text NOT NULL,
	"message" text NOT NULL,
	"attachment_file_id" uuid,
	"context_company_id" uuid,
	"route" text NOT NULL,
	"app_version" text NOT NULL,
	"app_release" text,
	"user_agent" text NOT NULL,
	"client" jsonb NOT NULL,
	"status" text DEFAULT 'new' NOT NULL,
	"admin_note" text,
	"status_changed_at" timestamp with time zone,
	"status_changed_by" uuid,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "feedback_category" CHECK ("feedback"."category" in ('bug', 'suggestion', 'question')),
	CONSTRAINT "feedback_status" CHECK ("feedback"."status" in ('new', 'in_review', 'done')),
	CONSTRAINT "feedback_message_length" CHECK (char_length("feedback"."message") between 10 and 2000),
	CONSTRAINT "feedback_route_length" CHECK (char_length("feedback"."route") between 1 and 300),
	CONSTRAINT "feedback_app_version_length" CHECK (char_length("feedback"."app_version") between 1 and 40),
	CONSTRAINT "feedback_app_release_length" CHECK (char_length("feedback"."app_release") <= 40),
	CONSTRAINT "feedback_user_agent_length" CHECK (char_length("feedback"."user_agent") <= 500),
	CONSTRAINT "feedback_admin_note_length" CHECK (char_length("feedback"."admin_note") <= 2000),
	CONSTRAINT "feedback_resolved_when_done" CHECK (("feedback"."status" = 'done') = ("feedback"."resolved_at" is not null))
);
--> statement-breakpoint
ALTER TABLE "files" DROP CONSTRAINT "files_purpose";--> statement-breakpoint
ALTER TABLE "files" DROP CONSTRAINT "files_company_by_purpose";--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_reporter_user_id_users_id_fk" FOREIGN KEY ("reporter_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_attachment_file_id_files_id_fk" FOREIGN KEY ("attachment_file_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_context_company_id_companies_id_fk" FOREIGN KEY ("context_company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feedback" ADD CONSTRAINT "feedback_status_changed_by_users_id_fk" FOREIGN KEY ("status_changed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "feedback_status_created_idx" ON "feedback" USING btree ("status","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "feedback_created_idx" ON "feedback" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "feedback_reporter_created_idx" ON "feedback" USING btree ("reporter_user_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "feedback_resolved_at_idx" ON "feedback" USING btree ("resolved_at") WHERE "feedback"."resolved_at" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "feedback_attachment_file_key" ON "feedback" USING btree ("attachment_file_id") WHERE "feedback"."attachment_file_id" is not null;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_purpose" CHECK ("files"."purpose" in ('group_logo', 'company_logo', 'avatar', 'attachment', 'import', 'request_attachment', 'feedback_attachment'));--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_company_by_purpose" CHECK (("files"."purpose" in ('group_logo', 'avatar', 'feedback_attachment')) = ("files"."company_id" is null));