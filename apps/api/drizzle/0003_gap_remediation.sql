ALTER TABLE "suppliers" ADD COLUMN IF NOT EXISTS "gstin" varchar(24);
ALTER TABLE "suppliers" ADD COLUMN IF NOT EXISTS "notes" text;
ALTER TABLE "sync_commands" ADD COLUMN IF NOT EXISTS "actor_user_id" uuid REFERENCES "public"."users"("id");

CREATE TABLE IF NOT EXISTS "supplier_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL REFERENCES "public"."organisations"("id"),
	"store_id" uuid NOT NULL,
	"supplier_id" uuid NOT NULL,
	"purchase_order_id" uuid,
	"purchase_receipt_id" uuid,
	"amount_minor" bigint NOT NULL,
	"method" varchar(24) NOT NULL,
	"reference_note" varchar(120),
	"paid_by" uuid NOT NULL REFERENCES "public"."users"("id"),
	"paid_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "supplier_payments_amount_chk" CHECK (amount_minor > 0),
	CONSTRAINT "supplier_payments_org_store_fk" FOREIGN KEY ("organisation_id","store_id") REFERENCES "public"."stores"("organisation_id","id"),
	CONSTRAINT "supplier_payments_org_supplier_fk" FOREIGN KEY ("organisation_id","supplier_id") REFERENCES "public"."suppliers"("organisation_id","id"),
	CONSTRAINT "supplier_payments_org_po_fk" FOREIGN KEY ("organisation_id","purchase_order_id") REFERENCES "public"."purchase_orders"("organisation_id","id"),
	CONSTRAINT "supplier_payments_org_receipt_fk" FOREIGN KEY ("organisation_id","purchase_receipt_id") REFERENCES "public"."purchase_receipts"("organisation_id","id")
);

CREATE TABLE IF NOT EXISTS "sale_returns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL REFERENCES "public"."organisations"("id"),
	"store_id" uuid NOT NULL,
	"sale_id" uuid NOT NULL,
	"return_number" varchar(32) NOT NULL,
	"refund_method" varchar(24) NOT NULL,
	"refund_amount_minor" bigint NOT NULL,
	"reason" text NOT NULL,
	"processed_by" uuid NOT NULL REFERENCES "public"."users"("id"),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "sale_returns_org_id_uq" UNIQUE("organisation_id","id"),
	CONSTRAINT "sale_returns_store_num_uq" UNIQUE("store_id","return_number"),
	CONSTRAINT "sale_returns_amount_chk" CHECK (refund_amount_minor >= 0),
	CONSTRAINT "sale_returns_org_store_fk" FOREIGN KEY ("organisation_id","store_id") REFERENCES "public"."stores"("organisation_id","id"),
	CONSTRAINT "sale_returns_org_sale_fk" FOREIGN KEY ("organisation_id","sale_id") REFERENCES "public"."sales"("organisation_id","id")
);

CREATE TABLE IF NOT EXISTS "sale_return_items" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organisation_id" uuid NOT NULL REFERENCES "public"."organisations"("id"),
	"return_id" uuid NOT NULL,
	"sale_item_id" uuid NOT NULL REFERENCES "public"."sale_items"("id"),
	"product_id" uuid NOT NULL,
	"batch_id" uuid REFERENCES "public"."product_batches"("id"),
	"quantity" numeric(18, 4) NOT NULL,
	"refund_minor" bigint NOT NULL,
	CONSTRAINT "sale_return_items_qty_chk" CHECK (quantity > 0),
	CONSTRAINT "sale_return_items_refund_chk" CHECK (refund_minor >= 0),
	CONSTRAINT "sale_return_items_org_return_fk" FOREIGN KEY ("organisation_id","return_id") REFERENCES "public"."sale_returns"("organisation_id","id"),
	CONSTRAINT "sale_return_items_org_product_fk" FOREIGN KEY ("organisation_id","product_id") REFERENCES "public"."products"("organisation_id","id")
);

CREATE INDEX IF NOT EXISTS "sync_commands_actor_idx" ON "sync_commands" ("organisation_id", "actor_user_id") WHERE "actor_user_id" IS NOT NULL;
CREATE INDEX IF NOT EXISTS "supplier_payments_org_sup_idx" ON "supplier_payments" ("organisation_id", "supplier_id", "paid_at" DESC);
CREATE INDEX IF NOT EXISTS "sale_returns_org_sale_idx" ON "sale_returns" ("organisation_id", "sale_id", "created_at" DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kirana') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "supplier_payments" TO kirana;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "sale_returns" TO kirana;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "sale_return_items" TO kirana;
  END IF;
END;
$$;
