CREATE TABLE "leave_cancellations" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"leave_request_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"approval_instance_id" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"idempotency_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "leave_cancellations_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "leave_cancellations_idempotency_key" UNIQUE("company_id","employee_id","idempotency_key"),
	CONSTRAINT "leave_cancellations_reason_length" CHECK (char_length("leave_cancellations"."reason") between 5 and 500),
	CONSTRAINT "leave_cancellations_status" CHECK ("leave_cancellations"."status" in ('pending', 'approved', 'rejected', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "leave_request_days" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"leave_request_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"date" date NOT NULL,
	"portion" text NOT NULL,
	"amount" numeric(3, 1) NOT NULL,
	"period_start" date NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"freed_reason" text,
	CONSTRAINT "leave_request_days_portion" CHECK ("leave_request_days"."portion" in ('full', 'first_half', 'second_half')),
	CONSTRAINT "leave_request_days_amount" CHECK (("leave_request_days"."portion" = 'full' and "leave_request_days"."amount" = 1) or ("leave_request_days"."portion" <> 'full' and "leave_request_days"."amount" = 0.5)),
	CONSTRAINT "leave_request_days_freed_reason" CHECK ("leave_request_days"."freed_reason" in ('recount', 'employment_ended'))
);
--> statement-breakpoint
CREATE TABLE "leave_requests" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"leave_type_id" uuid NOT NULL,
	"start_date" date NOT NULL,
	"end_date" date NOT NULL,
	"half_day_part" text,
	"days_count" numeric(6, 2) NOT NULL,
	"reason" text NOT NULL,
	"attachment_file_id" uuid,
	"handover_employee_id" uuid,
	"status" text DEFAULT 'pending' NOT NULL,
	"origin" text DEFAULT 'self' NOT NULL,
	"approval_instance_id" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"cancelled_at" timestamp with time zone,
	"cancel_kind" text,
	"cancel_reason" text,
	"idempotency_key" text NOT NULL,
	"request_hash" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "leave_requests_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "leave_requests_idempotency_key" UNIQUE("company_id","employee_id","idempotency_key"),
	CONSTRAINT "leave_requests_dates" CHECK ("leave_requests"."end_date" >= "leave_requests"."start_date"),
	CONSTRAINT "leave_requests_half_day" CHECK ("leave_requests"."half_day_part" is null or ("leave_requests"."half_day_part" in ('first_half', 'second_half') and "leave_requests"."start_date" = "leave_requests"."end_date")),
	CONSTRAINT "leave_requests_days_count" CHECK ("leave_requests"."days_count" >= 0),
	CONSTRAINT "leave_requests_reason_length" CHECK (char_length("leave_requests"."reason") between 3 and 500),
	CONSTRAINT "leave_requests_status" CHECK ("leave_requests"."status" in ('pending', 'approved', 'rejected', 'cancelled')),
	CONSTRAINT "leave_requests_origin" CHECK ("leave_requests"."origin" in ('self', 'hr')),
	CONSTRAINT "leave_requests_cancel_kind" CHECK ("leave_requests"."cancel_kind" in ('withdrawn', 'cancellation_approved', 'hr', 'employment_ended', 'no_days_left')),
	CONSTRAINT "leave_requests_cancelled" CHECK (("leave_requests"."status" = 'cancelled') = ("leave_requests"."cancel_kind" is not null))
);
--> statement-breakpoint
ALTER TABLE "files" DROP CONSTRAINT "files_purpose";--> statement-breakpoint
ALTER TABLE "leave_cancellations" ADD CONSTRAINT "leave_cancellations_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_cancellations" ADD CONSTRAINT "leave_cancellations_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_cancellations" ADD CONSTRAINT "leave_cancellations_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_cancellations" ADD CONSTRAINT "leave_cancellations_request_fk" FOREIGN KEY ("company_id","leave_request_id") REFERENCES "public"."leave_requests"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_cancellations" ADD CONSTRAINT "leave_cancellations_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_cancellations" ADD CONSTRAINT "leave_cancellations_instance_fk" FOREIGN KEY ("company_id","approval_instance_id") REFERENCES "public"."approval_instances"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_request_days" ADD CONSTRAINT "leave_request_days_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_request_days" ADD CONSTRAINT "leave_request_days_request_fk" FOREIGN KEY ("company_id","leave_request_id") REFERENCES "public"."leave_requests"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_request_days" ADD CONSTRAINT "leave_request_days_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_attachment_file_id_files_id_fk" FOREIGN KEY ("attachment_file_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_type_fk" FOREIGN KEY ("company_id","leave_type_id") REFERENCES "public"."leave_types"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_handover_fk" FOREIGN KEY ("company_id","handover_employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_requests" ADD CONSTRAINT "leave_requests_instance_fk" FOREIGN KEY ("company_id","approval_instance_id") REFERENCES "public"."approval_instances"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "leave_cancellations_pending_key" ON "leave_cancellations" USING btree ("company_id","leave_request_id") WHERE "leave_cancellations"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "leave_request_days_company_date_active_idx" ON "leave_request_days" USING btree ("company_id","date") WHERE "leave_request_days"."active";--> statement-breakpoint
CREATE INDEX "leave_request_days_company_request_idx" ON "leave_request_days" USING btree ("company_id","leave_request_id");--> statement-breakpoint
CREATE INDEX "leave_requests_company_employee_start_idx" ON "leave_requests" USING btree ("company_id","employee_id","start_date");--> statement-breakpoint
CREATE INDEX "leave_requests_company_status_start_idx" ON "leave_requests" USING btree ("company_id","status","start_date");--> statement-breakpoint
CREATE INDEX "leave_requests_company_type_start_idx" ON "leave_requests" USING btree ("company_id","leave_type_id","start_date");--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_purpose" CHECK ("files"."purpose" in ('group_logo', 'company_logo', 'avatar', 'attachment', 'import', 'request_attachment'));