CREATE TABLE "workflow_instances" (
	"key" text PRIMARY KEY NOT NULL,
	"workflow" text NOT NULL,
	"instance_id" text NOT NULL,
	"status" text NOT NULL,
	"params" text NOT NULL,
	"output" text,
	"error_name" text,
	"error_message" text,
	"run_count" integer DEFAULT 0 NOT NULL,
	"runner_token" text,
	"heartbeat_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"success_retention_seconds" integer NOT NULL,
	"error_retention_seconds" integer NOT NULL,
	"expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "workflow_steps" (
	"seq" bigserial PRIMARY KEY NOT NULL,
	"instance_key" text NOT NULL,
	"name" text NOT NULL,
	"status" text NOT NULL,
	"output" text,
	"error_name" text,
	"error_message" text,
	"attempts" integer NOT NULL,
	"completed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_steps" ADD CONSTRAINT "workflow_steps_instance_key_workflow_instances_key_fk" FOREIGN KEY ("instance_key") REFERENCES "public"."workflow_instances"("key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "workflow_instances_active_idx" ON "workflow_instances" USING btree ("status","heartbeat_at");--> statement-breakpoint
CREATE INDEX "workflow_instances_expires_idx" ON "workflow_instances" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "workflow_steps_instance_name_idx" ON "workflow_steps" USING btree ("instance_key","name");