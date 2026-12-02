CREATE TABLE "company_settings" (
	"company_id" uuid PRIMARY KEY NOT NULL,
	"work_week" smallint[] DEFAULT '{1,2,3,4,5}' NOT NULL,
	"default_locale" text DEFAULT 'id' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "company_settings_work_week" CHECK (cardinality("company_settings"."work_week") between 1 and 7 and "company_settings"."work_week" <@ '{1,2,3,4,5,6,7}'::smallint[]),
	CONSTRAINT "company_settings_default_locale" CHECK ("company_settings"."default_locale" in ('id', 'en'))
);
--> statement-breakpoint
ALTER TABLE "company_settings" ADD CONSTRAINT "company_settings_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "company_settings" ADD CONSTRAINT "company_settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;