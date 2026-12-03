CREATE TABLE "employee_import_rows" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"import_id" uuid NOT NULL,
	"row_no" integer NOT NULL,
	"data" jsonb NOT NULL,
	"errors" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text NOT NULL,
	"linked_account" boolean DEFAULT false NOT NULL,
	"employee_id" uuid,
	CONSTRAINT "employee_import_rows_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "employee_import_rows_row_no" CHECK ("employee_import_rows"."row_no" >= 2),
	CONSTRAINT "employee_import_rows_status" CHECK ("employee_import_rows"."status" in ('valid', 'invalid', 'created', 'skipped')),
	CONSTRAINT "employee_import_rows_employee" CHECK (("employee_import_rows"."status" = 'created') = ("employee_import_rows"."employee_id" is not null))
);
--> statement-breakpoint
CREATE TABLE "employee_imports" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"format" text NOT NULL,
	"status" text DEFAULT 'validating' NOT NULL,
	"headers" jsonb,
	"total_rows" integer DEFAULT 0 NOT NULL,
	"valid_rows" integer DEFAULT 0 NOT NULL,
	"invalid_rows" integer DEFAULT 0 NOT NULL,
	"linked_rows" integer DEFAULT 0 NOT NULL,
	"created_rows" integer DEFAULT 0 NOT NULL,
	"skipped_rows" integer DEFAULT 0 NOT NULL,
	"processed_rows" integer DEFAULT 0 NOT NULL,
	"send_invitations" boolean DEFAULT false NOT NULL,
	"invited_rows" integer DEFAULT 0 NOT NULL,
	"error_code" text,
	"error_detail" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	"confirmed_by" uuid,
	"completed_at" timestamp with time zone,
	CONSTRAINT "employee_imports_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "employee_imports_status" CHECK ("employee_imports"."status" in ('validating', 'validated', 'importing', 'completed', 'failed', 'cancelled')),
	CONSTRAINT "employee_imports_format" CHECK ("employee_imports"."format" in ('xlsx', 'csv')),
	CONSTRAINT "employee_imports_counts" CHECK ("employee_imports"."total_rows" >= 0 and "employee_imports"."valid_rows" >= 0 and "employee_imports"."invalid_rows" >= 0 and "employee_imports"."linked_rows" >= 0 and "employee_imports"."created_rows" >= 0 and "employee_imports"."skipped_rows" >= 0 and "employee_imports"."processed_rows" >= 0 and "employee_imports"."invited_rows" >= 0)
);
--> statement-breakpoint
ALTER TABLE "files" DROP CONSTRAINT "files_purpose";--> statement-breakpoint
ALTER TABLE "employee_import_rows" ADD CONSTRAINT "employee_import_rows_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_import_rows" ADD CONSTRAINT "employee_import_rows_import_fk" FOREIGN KEY ("company_id","import_id") REFERENCES "public"."employee_imports"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_import_rows" ADD CONSTRAINT "employee_import_rows_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_imports" ADD CONSTRAINT "employee_imports_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_imports" ADD CONSTRAINT "employee_imports_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_imports" ADD CONSTRAINT "employee_imports_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "employee_imports" ADD CONSTRAINT "employee_imports_confirmed_by_users_id_fk" FOREIGN KEY ("confirmed_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "employee_import_rows_import_row_key" ON "employee_import_rows" USING btree ("company_id","import_id","row_no");--> statement-breakpoint
CREATE INDEX "employee_import_rows_import_status_idx" ON "employee_import_rows" USING btree ("company_id","import_id","status","row_no");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_imports_file_id_key" ON "employee_imports" USING btree ("file_id");--> statement-breakpoint
CREATE UNIQUE INDEX "employee_imports_company_running_key" ON "employee_imports" USING btree ("company_id") WHERE "employee_imports"."status" in ('validating', 'importing');--> statement-breakpoint
CREATE INDEX "employee_imports_company_created_idx" ON "employee_imports" USING btree ("company_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_purpose" CHECK ("files"."purpose" in ('group_logo', 'company_logo', 'avatar', 'attachment', 'import'));