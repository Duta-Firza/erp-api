CREATE TABLE "leave_balance_import_rows" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"row_no" integer NOT NULL,
	"data" jsonb NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text NOT NULL,
	"employee_id" uuid,
	"leave_type_id" uuid,
	CONSTRAINT "leave_balance_import_rows_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "leave_balance_import_rows_row_no" CHECK ("leave_balance_import_rows"."row_no" >= 2),
	CONSTRAINT "leave_balance_import_rows_status" CHECK ("leave_balance_import_rows"."status" in ('valid', 'invalid', 'imported', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "leave_balance_imports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"format" text NOT NULL,
	"status" text DEFAULT 'validating' NOT NULL,
	"headers" jsonb,
	"total_rows" integer DEFAULT 0 NOT NULL,
	"valid_rows" integer DEFAULT 0 NOT NULL,
	"invalid_rows" integer DEFAULT 0 NOT NULL,
	"imported_rows" integer DEFAULT 0 NOT NULL,
	"skipped_rows" integer DEFAULT 0 NOT NULL,
	"processed_rows" integer DEFAULT 0 NOT NULL,
	"error_code" text,
	"error_detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	"confirmed_by" uuid,
	"completed_at" timestamp with time zone,
	CONSTRAINT "leave_balance_imports_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "leave_balance_imports_status" CHECK ("leave_balance_imports"."status" in ('validating', 'validated', 'importing', 'completed', 'failed', 'cancelled')),
	CONSTRAINT "leave_balance_imports_format" CHECK ("leave_balance_imports"."format" in ('xlsx', 'csv')),
	CONSTRAINT "leave_balance_imports_counts" CHECK ("leave_balance_imports"."total_rows" >= 0 and "leave_balance_imports"."valid_rows" >= 0 and "leave_balance_imports"."invalid_rows" >= 0 and "leave_balance_imports"."imported_rows" >= 0 and "leave_balance_imports"."skipped_rows" >= 0 and "leave_balance_imports"."processed_rows" >= 0)
);
--> statement-breakpoint
CREATE TABLE "leave_bulk_grants" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"leave_type_id" uuid NOT NULL,
	"period_start" date NOT NULL,
	"mode" text NOT NULL,
	"days" numeric(6, 2),
	"note" text NOT NULL,
	"employee_count" integer NOT NULL,
	"skipped_count" integer NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "leave_bulk_grants_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "leave_bulk_grants_idempotency_key" UNIQUE("company_id","idempotency_key"),
	CONSTRAINT "leave_bulk_grants_mode" CHECK ("leave_bulk_grants"."mode" in ('policy', 'fixed')),
	CONSTRAINT "leave_bulk_grants_days" CHECK (("leave_bulk_grants"."mode" = 'policy' and "leave_bulk_grants"."days" is null) or ("leave_bulk_grants"."mode" = 'fixed' and "leave_bulk_grants"."days" > 0)),
	CONSTRAINT "leave_bulk_grants_note_length" CHECK (char_length("leave_bulk_grants"."note") between 1 and 500),
	CONSTRAINT "leave_bulk_grants_counts" CHECK ("leave_bulk_grants"."employee_count" >= 0 and "leave_bulk_grants"."skipped_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "leave_balance_import_rows" ADD CONSTRAINT "leave_balance_import_rows_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_balance_import_rows" ADD CONSTRAINT "leave_balance_import_rows_import_fk" FOREIGN KEY ("company_id","import_id") REFERENCES "public"."leave_balance_imports"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_balance_import_rows" ADD CONSTRAINT "leave_balance_import_rows_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_balance_import_rows" ADD CONSTRAINT "leave_balance_import_rows_type_fk" FOREIGN KEY ("company_id","leave_type_id") REFERENCES "public"."leave_types"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_balance_imports" ADD CONSTRAINT "leave_balance_imports_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_balance_imports" ADD CONSTRAINT "leave_balance_imports_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_balance_imports" ADD CONSTRAINT "leave_balance_imports_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_balance_imports" ADD CONSTRAINT "leave_balance_imports_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_bulk_grants" ADD CONSTRAINT "leave_bulk_grants_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_bulk_grants" ADD CONSTRAINT "leave_bulk_grants_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_bulk_grants" ADD CONSTRAINT "leave_bulk_grants_type_fk" FOREIGN KEY ("company_id","leave_type_id") REFERENCES "public"."leave_types"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "leave_balance_import_rows_import_row_key" ON "leave_balance_import_rows" USING btree ("company_id","import_id","row_no");--> statement-breakpoint
CREATE INDEX "leave_balance_import_rows_import_status_idx" ON "leave_balance_import_rows" USING btree ("company_id","import_id","status","row_no");--> statement-breakpoint
CREATE UNIQUE INDEX "leave_balance_imports_file_id_key" ON "leave_balance_imports" USING btree ("file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "leave_balance_imports_company_running_key" ON "leave_balance_imports" USING btree ("company_id") WHERE "leave_balance_imports"."status" in ('validating', 'importing');--> statement-breakpoint
CREATE INDEX "leave_balance_imports_company_created_idx" ON "leave_balance_imports" USING btree ("company_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "leave_bulk_grants_company_created_idx" ON "leave_bulk_grants" USING btree ("company_id","created_at" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "leave_ledger" ADD CONSTRAINT "leave_ledger_bulk_grant_fk" FOREIGN KEY ("company_id","bulk_grant_id") REFERENCES "public"."leave_bulk_grants"("company_id","id") ON DELETE no action ON UPDATE no action;