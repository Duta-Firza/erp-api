CREATE TABLE "attendance_consents" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "attendance_consents_company_employee_version_key" UNIQUE("company_id","employee_id","version"),
	CONSTRAINT "attendance_consents_version" CHECK ("attendance_consents"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "attendance_events" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"device_time" timestamp with time zone,
	"local_date" date NOT NULL,
	"timezone" text NOT NULL,
	"latitude" numeric(9, 6),
	"longitude" numeric(9, 6),
	"accuracy_m" integer,
	"nearest_location_id" uuid,
	"distance_m" integer,
	"within_location" boolean,
	"flags" text[] DEFAULT '{}' NOT NULL,
	"source" text DEFAULT 'online' NOT NULL,
	"note" text,
	"device" jsonb,
	"address" text,
	"address_resolved_at" timestamp with time zone,
	"idempotency_key" text NOT NULL,
	"request_hash" "bytea" NOT NULL,
	"anonymized_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "attendance_events_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "attendance_events_idempotency_key" UNIQUE("company_id","employee_id","idempotency_key"),
	CONSTRAINT "attendance_events_kind" CHECK ("attendance_events"."kind" in ('in', 'out')),
	CONSTRAINT "attendance_events_timezone" CHECK ("attendance_events"."timezone" in ('Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura')),
	CONSTRAINT "attendance_events_flags" CHECK ("attendance_events"."flags" <@ '{outside_location,low_accuracy,no_location,offline}'::text[]),
	CONSTRAINT "attendance_events_source" CHECK ("attendance_events"."source" in ('online', 'offline', 'native')),
	CONSTRAINT "attendance_events_coordinates" CHECK (("attendance_events"."latitude" is null) = ("attendance_events"."longitude" is null)),
	CONSTRAINT "attendance_events_latitude" CHECK ("attendance_events"."latitude" between -90 and 90),
	CONSTRAINT "attendance_events_longitude" CHECK ("attendance_events"."longitude" between -180 and 180),
	CONSTRAINT "attendance_events_accuracy" CHECK ("attendance_events"."accuracy_m" >= 0),
	CONSTRAINT "attendance_events_distance" CHECK ("attendance_events"."distance_m" >= 0),
	CONSTRAINT "attendance_events_note_length" CHECK (char_length("attendance_events"."note") <= 500),
	CONSTRAINT "attendance_events_idempotency_key_length" CHECK (char_length("attendance_events"."idempotency_key") between 1 and 128)
);
--> statement-breakpoint
ALTER TABLE "attendance_consents" ADD CONSTRAINT "attendance_consents_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_consents" ADD CONSTRAINT "attendance_consents_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_consents" ADD CONSTRAINT "attendance_consents_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_nearest_location_fk" FOREIGN KEY ("company_id","nearest_location_id") REFERENCES "public"."work_locations"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "attendance_events_company_employee_occurred_idx" ON "attendance_events" USING btree ("company_id","employee_id","occurred_at");--> statement-breakpoint
CREATE INDEX "attendance_events_company_local_date_idx" ON "attendance_events" USING btree ("company_id","local_date");--> statement-breakpoint
CREATE INDEX "attendance_events_company_unanonymized_idx" ON "attendance_events" USING btree ("company_id","occurred_at") WHERE "attendance_events"."anonymized_at" is null;