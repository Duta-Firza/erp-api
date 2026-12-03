CREATE TABLE "leave_ledger" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"leave_type_id" uuid NOT NULL,
	"period_start" date NOT NULL,
	"period_end" date NOT NULL,
	"entry_type" text NOT NULL,
	"days" numeric(6, 2) NOT NULL,
	"effective_date" date NOT NULL,
	"expires_on" date,
	"reason_code" text,
	"note" text,
	"leave_request_id" uuid,
	"leave_cancellation_id" uuid,
	"bulk_grant_id" uuid,
	"balance_import_id" uuid,
	"idempotency_key" text NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "leave_ledger_idempotency_key" UNIQUE("company_id","idempotency_key"),
	CONSTRAINT "leave_ledger_entry_type" CHECK ("leave_ledger"."entry_type" in ('grant', 'accrual', 'usage', 'adjustment', 'carry_over', 'expiry', 'reversal')),
	CONSTRAINT "leave_ledger_days_sign" CHECK ("leave_ledger"."days" <> 0 and ("leave_ledger"."entry_type" not in ('grant', 'accrual', 'reversal') or "leave_ledger"."days" > 0) and ("leave_ledger"."entry_type" not in ('usage', 'expiry') or "leave_ledger"."days" < 0)),
	CONSTRAINT "leave_ledger_expires_on" CHECK ("leave_ledger"."expires_on" is null or ("leave_ledger"."entry_type" = 'carry_over' and "leave_ledger"."days" > 0)),
	CONSTRAINT "leave_ledger_period" CHECK ("leave_ledger"."period_end" >= "leave_ledger"."period_start"),
	CONSTRAINT "leave_ledger_reason_code" CHECK ("leave_ledger"."reason_code" in ('opening_balance', 'correction', 'extra_grant', 'payout', 'other', 'approval', 'cancellation', 'recount', 'employment_ended', 'hr')),
	CONSTRAINT "leave_ledger_note_length" CHECK (char_length("leave_ledger"."note") between 1 and 500),
	CONSTRAINT "leave_ledger_adjustment_note" CHECK ("leave_ledger"."entry_type" <> 'adjustment' or "leave_ledger"."note" is not null),
	CONSTRAINT "leave_ledger_idempotency_key_length" CHECK (char_length("leave_ledger"."idempotency_key") between 1 and 200)
);
--> statement-breakpoint
CREATE TABLE "leave_reconciliation_runs" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"trigger" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"finished_at" timestamp with time zone,
	"checked_count" integer DEFAULT 0 NOT NULL,
	"issue_count" integer DEFAULT 0 NOT NULL,
	"error_count" integer DEFAULT 0 NOT NULL,
	"issues" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by" uuid,
	CONSTRAINT "leave_reconciliation_runs_trigger" CHECK ("leave_reconciliation_runs"."trigger" in ('schedule', 'manual', 'cli')),
	CONSTRAINT "leave_reconciliation_runs_status" CHECK ("leave_reconciliation_runs"."status" in ('running', 'completed', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "leave_ledger" ADD CONSTRAINT "leave_ledger_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_ledger" ADD CONSTRAINT "leave_ledger_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_ledger" ADD CONSTRAINT "leave_ledger_employee_fk" FOREIGN KEY ("company_id","employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_ledger" ADD CONSTRAINT "leave_ledger_type_fk" FOREIGN KEY ("company_id","leave_type_id") REFERENCES "public"."leave_types"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_reconciliation_runs" ADD CONSTRAINT "leave_reconciliation_runs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "leave_reconciliation_runs" ADD CONSTRAINT "leave_reconciliation_runs_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "leave_ledger_balance_idx" ON "leave_ledger" USING btree ("company_id","employee_id","leave_type_id","period_start");--> statement-breakpoint
CREATE INDEX "leave_ledger_request_idx" ON "leave_ledger" USING btree ("company_id","leave_request_id");--> statement-breakpoint
CREATE INDEX "leave_ledger_effective_idx" ON "leave_ledger" USING btree ("company_id","effective_date");--> statement-breakpoint
CREATE INDEX "leave_reconciliation_runs_company_started_idx" ON "leave_reconciliation_runs" USING btree ("company_id","started_at" DESC NULLS LAST);