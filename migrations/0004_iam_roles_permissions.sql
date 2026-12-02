CREATE TABLE "group_role_assignments" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"user_id" uuid NOT NULL,
	"role_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "group_role_assignments_user_role_key" UNIQUE("user_id","role_id")
);
--> statement-breakpoint
CREATE TABLE "permissions" (
	"code" text PRIMARY KEY NOT NULL,
	"module" text NOT NULL,
	"scope" text NOT NULL,
	"description" text NOT NULL,
	"deprecated_at" timestamp with time zone,
	CONSTRAINT "permissions_code_format" CHECK ("permissions"."code" ~ '^[a-z][a-z_]*[.][a-z][a-z_]*[.][a-z][a-z_]*$'),
	CONSTRAINT "permissions_module" CHECK ("permissions"."module" in ('iam', 'org', 'people', 'platform', 'attendance', 'approvals', 'leave')),
	CONSTRAINT "permissions_scope" CHECK ("permissions"."scope" in ('group', 'company'))
);
--> statement-breakpoint
CREATE TABLE "role_permissions" (
	"role_id" uuid NOT NULL,
	"permission_code" text NOT NULL,
	CONSTRAINT "role_permissions_pkey" PRIMARY KEY("role_id","permission_code")
);
--> statement-breakpoint
CREATE TABLE "roles" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"code" text NOT NULL,
	"scope" text NOT NULL,
	"is_system" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "roles_code_key" UNIQUE("code"),
	CONSTRAINT "roles_code_format" CHECK ("roles"."code" ~ '^[a-z][a-z_]*$'),
	CONSTRAINT "roles_scope" CHECK ("roles"."scope" in ('group', 'company'))
);
--> statement-breakpoint
ALTER TABLE "group_role_assignments" ADD CONSTRAINT "group_role_assignments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_role_assignments" ADD CONSTRAINT "group_role_assignments_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "group_role_assignments" ADD CONSTRAINT "group_role_assignments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_role_id_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."roles"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_permissions" ADD CONSTRAINT "role_permissions_permission_code_permissions_code_fk" FOREIGN KEY ("permission_code") REFERENCES "public"."permissions"("code") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "group_role_assignments_role_id_idx" ON "group_role_assignments" USING btree ("role_id");--> statement-breakpoint
CREATE INDEX "role_permissions_permission_code_idx" ON "role_permissions" USING btree ("permission_code");