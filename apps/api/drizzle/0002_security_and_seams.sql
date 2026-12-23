CREATE TABLE "dead_letter_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"queue_name" varchar(64) NOT NULL,
	"job_id" varchar(128) NOT NULL,
	"organisation_id" uuid,
	"store_id" uuid,
	"event_type" varchar(64),
	"attempts_made" smallint DEFAULT 0 NOT NULL,
	"payload_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "dead_letter_jobs_queue_job_uq" UNIQUE("queue_name","job_id")
);
--> statement-breakpoint
ALTER TABLE "idempotency_keys" DROP CONSTRAINT "idempotency_keys_org_route_idem_uq";--> statement-breakpoint
ALTER TABLE "memberships" ADD COLUMN "invite_token_hash" char(64);--> statement-breakpoint
ALTER TABLE "memberships" ADD COLUMN "invite_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD COLUMN "store_id" uuid;--> statement-breakpoint
ALTER TABLE "dead_letter_jobs" ADD CONSTRAINT "dead_letter_jobs_organisation_id_organisations_id_fk" FOREIGN KEY ("organisation_id") REFERENCES "public"."organisations"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "dead_letter_jobs_org_created_idx" ON "dead_letter_jobs" USING btree ("organisation_id","created_at");--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_org_store_fk" FOREIGN KEY ("organisation_id","store_id") REFERENCES "public"."stores"("organisation_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "memberships_invite_token_hash_uidx" ON "memberships" USING btree ("invite_token_hash") WHERE "memberships"."invite_token_hash" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_scope_uidx" ON "idempotency_keys" USING btree ("organisation_id","actor_id",COALESCE("store_id", '00000000-0000-0000-0000-000000000000'::uuid),"route_key","idem_key");--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kirana') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "dead_letter_jobs" TO kirana;
  END IF;
END;
$$;