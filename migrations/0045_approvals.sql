CREATE TABLE "approval_actions" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"instance_id" uuid NOT NULL,
	"step" integer,
	"action" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_user_id" uuid,
	"reason" text,
	"reason_code" text,
	"metadata" jsonb,
	"acted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_actions_action" CHECK ("approval_actions"."action" in ('submit', 'approve', 'reject', 'skip', 'reassign', 'cancel')),
	CONSTRAINT "approval_actions_actor_type" CHECK ("approval_actions"."actor_type" in ('user', 'system')),
	CONSTRAINT "approval_actions_user_actor" CHECK ("approval_actions"."actor_type" <> 'user' or "approval_actions"."actor_user_id" is not null),
	CONSTRAINT "approval_actions_reason_length" CHECK (char_length("approval_actions"."reason") between 1 and 500),
	CONSTRAINT "approval_actions_reason_code" CHECK ("approval_actions"."reason_code" in ('self', 'already_approved', 'manager_changed', 'position_changed', 'role_changed', 'approver_left', 'withdrawn', 'admin', 'requester_left', 'expired'))
);
--> statement-breakpoint
CREATE TABLE "approval_assignees" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"instance_id" uuid NOT NULL,
	"step" integer NOT NULL,
	"user_id" uuid NOT NULL,
	"employee_id" uuid,
	"source" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp with time zone,
	CONSTRAINT "approval_assignees_step" CHECK ("approval_assignees"."step" between 1 and 5),
	CONSTRAINT "approval_assignees_source" CHECK ("approval_assignees"."source" in ('resolver', 'fallback_hr_admin', 'fallback_company_admin', 'reassigned')),
	CONSTRAINT "approval_assignees_status" CHECK ("approval_assignees"."status" in ('pending', 'approved', 'rejected', 'superseded', 'removed')),
	CONSTRAINT "approval_assignees_closed_at" CHECK (("approval_assignees"."status" = 'pending') = ("approval_assignees"."closed_at" is null))
);
--> statement-breakpoint
CREATE TABLE "approval_flows" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"request_type" text NOT NULL,
	"steps" jsonb NOT NULL,
	"skip_repeated_approver" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by" uuid,
	CONSTRAINT "approval_flows_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "approval_flows_company_type_key" UNIQUE("company_id","request_type"),
	CONSTRAINT "approval_flows_request_type" CHECK ("approval_flows"."request_type" in ('leave_request', 'leave_cancellation', 'attendance_correction', 'test_request')),
	CONSTRAINT "approval_flows_steps" CHECK (jsonb_typeof("approval_flows"."steps") = 'array' and jsonb_array_length("approval_flows"."steps") between 1 and 5)
);
--> statement-breakpoint
CREATE TABLE "approval_instances" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"company_id" uuid NOT NULL,
	"request_type" text NOT NULL,
	"request_id" uuid NOT NULL,
	"requester_employee_id" uuid NOT NULL,
	"requester_user_id" uuid NOT NULL,
	"flow_id" uuid,
	"steps" jsonb NOT NULL,
	"skip_repeated_approver" boolean NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"current_step" integer,
	"needs_assignment" boolean DEFAULT false NOT NULL,
	"cancel_reason" text,
	"submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"step_started_at" timestamp with time zone,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "approval_instances_company_id_id_key" UNIQUE("company_id","id"),
	CONSTRAINT "approval_instances_request_type" CHECK ("approval_instances"."request_type" in ('leave_request', 'leave_cancellation', 'attendance_correction', 'test_request')),
	CONSTRAINT "approval_instances_status" CHECK ("approval_instances"."status" in ('pending', 'approved', 'rejected', 'cancelled')),
	CONSTRAINT "approval_instances_cancel_reason" CHECK ("approval_instances"."cancel_reason" in ('withdrawn', 'admin', 'requester_left', 'expired')),
	CONSTRAINT "approval_instances_cancelled" CHECK (("approval_instances"."status" = 'cancelled') = ("approval_instances"."cancel_reason" is not null)),
	CONSTRAINT "approval_instances_current_step" CHECK (("approval_instances"."status" = 'pending') = ("approval_instances"."current_step" is not null)),
	CONSTRAINT "approval_instances_decided_at" CHECK (("approval_instances"."status" = 'pending') = ("approval_instances"."decided_at" is null))
);
--> statement-breakpoint
ALTER TABLE "approval_actions" ADD CONSTRAINT "approval_actions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_actions" ADD CONSTRAINT "approval_actions_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_actions" ADD CONSTRAINT "approval_actions_instance_fk" FOREIGN KEY ("company_id","instance_id") REFERENCES "public"."approval_instances"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_assignees" ADD CONSTRAINT "approval_assignees_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_assignees" ADD CONSTRAINT "approval_assignees_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_assignees" ADD CONSTRAINT "approval_assignees_instance_fk" FOREIGN KEY ("company_id","instance_id") REFERENCES "public"."approval_instances"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_flows" ADD CONSTRAINT "approval_flows_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_flows" ADD CONSTRAINT "approval_flows_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_flows" ADD CONSTRAINT "approval_flows_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_instances" ADD CONSTRAINT "approval_instances_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_instances" ADD CONSTRAINT "approval_instances_requester_user_id_users_id_fk" FOREIGN KEY ("requester_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_instances" ADD CONSTRAINT "approval_instances_requester_fk" FOREIGN KEY ("company_id","requester_employee_id") REFERENCES "public"."employees"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "approval_instances" ADD CONSTRAINT "approval_instances_flow_fk" FOREIGN KEY ("company_id","flow_id") REFERENCES "public"."approval_flows"("company_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "approval_actions_company_instance_acted_idx" ON "approval_actions" USING btree ("company_id","instance_id","acted_at");--> statement-breakpoint
CREATE INDEX "approval_actions_company_actor_acted_idx" ON "approval_actions" USING btree ("company_id","actor_user_id","acted_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "approval_assignees_pending_key" ON "approval_assignees" USING btree ("company_id","instance_id","step","user_id") WHERE "approval_assignees"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "approval_assignees_company_user_status_idx" ON "approval_assignees" USING btree ("company_id","user_id","status");--> statement-breakpoint
CREATE INDEX "approval_assignees_user_pending_idx" ON "approval_assignees" USING btree ("user_id") WHERE "approval_assignees"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "approval_assignees_company_instance_idx" ON "approval_assignees" USING btree ("company_id","instance_id","step");--> statement-breakpoint
CREATE UNIQUE INDEX "approval_instances_pending_request_key" ON "approval_instances" USING btree ("company_id","request_type","request_id") WHERE "approval_instances"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "approval_instances_company_status_submitted_idx" ON "approval_instances" USING btree ("company_id","status","submitted_at");--> statement-breakpoint
CREATE INDEX "approval_instances_company_requester_submitted_idx" ON "approval_instances" USING btree ("company_id","requester_user_id","submitted_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "approval_instances_company_request_idx" ON "approval_instances" USING btree ("company_id","request_type","request_id");