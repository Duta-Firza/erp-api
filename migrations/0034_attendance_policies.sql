CREATE TABLE "attendance_policies" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"require_location" boolean DEFAULT true NOT NULL,
	"location_mode" text DEFAULT 'flag' NOT NULL,
	"flagged_arrangements" text[] DEFAULT '{office}' NOT NULL,
	"note_required_when_flagged" boolean DEFAULT false NOT NULL,
	"accuracy_threshold_m" integer DEFAULT 100 NOT NULL,
	"clock_in_early_minutes" integer DEFAULT 120,
	"max_shift_hours" integer DEFAULT 16 NOT NULL,
	"allow_offline" boolean DEFAULT true NOT NULL,
	"offline_max_age_hours" integer DEFAULT 72 NOT NULL,
	"location_retention_days" integer DEFAULT 365 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "attendance_policies_location_mode" CHECK ("attendance_policies"."location_mode" in ('record', 'flag')),
	CONSTRAINT "attendance_policies_flagged_arrangements" CHECK ("attendance_policies"."flagged_arrangements" <@ '{office,remote,hybrid,field}'::text[]),
	CONSTRAINT "attendance_policies_accuracy_threshold_m" CHECK ("attendance_policies"."accuracy_threshold_m" between 10 and 1000),
	CONSTRAINT "attendance_policies_clock_in_early_minutes" CHECK ("attendance_policies"."clock_in_early_minutes" between 0 and 720),
	CONSTRAINT "attendance_policies_max_shift_hours" CHECK ("attendance_policies"."max_shift_hours" between 4 and 24),
	CONSTRAINT "attendance_policies_offline_max_age_hours" CHECK ("attendance_policies"."offline_max_age_hours" between 1 and 168),
	CONSTRAINT "attendance_policies_location_retention_days" CHECK ("attendance_policies"."location_retention_days" between 90 and 1825)
);
--> statement-breakpoint
ALTER TABLE "attendance_policies" ADD CONSTRAINT "attendance_policies_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_policies" ADD CONSTRAINT "attendance_policies_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;