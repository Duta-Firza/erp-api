CREATE TABLE "attendance_corrections" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"local_date" date NOT NULL,
	"timezone" text NOT NULL,
	"changes" jsonb NOT NULL,
	"reason" text NOT NULL,
	"attachment_file_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"origin" text DEFAULT 'self' NOT NULL,
	"approval_instance_id" uuid,
	"day_summary" jsonb,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"decision_note" text,
	"applied_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"idempotency_key" text NOT NULL,
	"request_hash" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "attendance_corrections_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "attendance_corrections_idempotency_key" UNIQUE("company_id","employee_id","idempotency_key"),
	CONSTRAINT "attendance_corrections_timezone" CHECK ("attendance_corrections"."timezone" in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')),
	CONSTRAINT "attendance_corrections_changes" CHECK (jsonb_typeof("attendance_corrections"."changes") = 'array' and jsonb_array_length("attendance_corrections"."changes") between 1 and 6),
	CONSTRAINT "attendance_corrections_reason_length" CHECK (char_length("attendance_corrections"."reason") between 10 and 500),
	CONSTRAINT "attendance_corrections_status" CHECK ("attendance_corrections"."status" in ('pending', 'approved', 'rejected', 'cancelled')),
	CONSTRAINT "attendance_corrections_origin" CHECK ("attendance_corrections"."origin" in ('self', 'hr')),
	CONSTRAINT "attendance_corrections_hr_without_instance" CHECK ("attendance_corrections"."origin" = 'self' or "attendance_corrections"."approval_instance_id" is null),
	CONSTRAINT "attendance_corrections_idempotency_key_length" CHECK (char_length("attendance_corrections"."idempotency_key") between 1 and 128)
);
--> statement-breakpoint
CREATE TABLE "attendance_event_voids" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"event_id" uuid NOT NULL,
	"correction_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_event_voids_company_event_key" UNIQUE("company_id","event_id"),
	CONSTRAINT "attendance_event_voids_reason_length" CHECK (char_length("attendance_event_voids"."reason") between 1 and 500)
);
--> statement-breakpoint
ALTER TABLE "attendance_days" DROP CONSTRAINT "attendance_days_flags";--> statement-breakpoint
ALTER TABLE "attendance_events" DROP CONSTRAINT "attendance_events_flags";--> statement-breakpoint
ALTER TABLE "attendance_events" DROP CONSTRAINT "attendance_events_source";--> statement-breakpoint
ALTER TABLE "attendance_events" ADD COLUMN "correction_id" uuid;--> statement-breakpoint
ALTER TABLE "attendance_policies" ADD COLUMN "correction_window_days" integer DEFAULT 7 NOT NULL;--> statement-breakpoint
ALTER TABLE "attendance_policies" ADD COLUMN "correction_monthly_limit" integer;--> statement-breakpoint
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_attachment_file_id_files_id_fk" FOREIGN KEY ("attachment_file_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_corrections" ADD CONSTRAINT "attendance_corrections_instance_fk" FOREIGN KEY ("company_id","approval_instance_id") REFERENCES "public"."approval_instances"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_event_voids" ADD CONSTRAINT "attendance_event_voids_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_event_voids" ADD CONSTRAINT "attendance_event_voids_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_event_voids" ADD CONSTRAINT "attendance_event_voids_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_event_voids" ADD CONSTRAINT "attendance_event_voids_event_fk" FOREIGN KEY ("company_id","event_id") REFERENCES "public"."attendance_events"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_event_voids" ADD CONSTRAINT "attendance_event_voids_correction_fk" FOREIGN KEY ("company_id","correction_id") REFERENCES "public"."attendance_corrections"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "attendance_corrections_pending_key" ON "attendance_corrections" USING btree ("company_id","employee_id","local_date") WHERE "attendance_corrections"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "attendance_corrections_company_status_date_idx" ON "attendance_corrections" USING btree ("company_id","status","local_date");--> statement-breakpoint
CREATE INDEX "attendance_corrections_company_employee_date_idx" ON "attendance_corrections" USING btree ("company_id","employee_id","local_date");--> statement-breakpoint
CREATE INDEX "attendance_event_voids_company_correction_idx" ON "attendance_event_voids" USING btree ("company_id","correction_id");--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_correction_fk" FOREIGN KEY ("company_id","correction_id") REFERENCES "public"."attendance_corrections"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_flags" CHECK ("attendance_days"."flags" <@ '{outside_location,low_accuracy,no_location,offline,manual,correction,clocked_on_leave}'::text[]);--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_flags" CHECK ("attendance_events"."flags" <@ '{outside_location,low_accuracy,no_location,offline,manual,correction}'::text[]);--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_source" CHECK ("attendance_events"."source" in ('online', 'offline', 'native', 'hr', 'correction'));--> statement-breakpoint
ALTER TABLE "attendance_policies" ADD CONSTRAINT "attendance_policies_correction_window_days" CHECK ("attendance_policies"."correction_window_days" between 1 and 60);--> statement-breakpoint
ALTER TABLE "attendance_policies" ADD CONSTRAINT "attendance_policies_correction_monthly_limit" CHECK ("attendance_policies"."correction_monthly_limit" between 1 and 31);