CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS citext;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "products_name_trgm_idx" ON "products" USING gin ("name" gin_trgm_ops) WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "products_sku_trgm_idx" ON "products" USING gin ("sku" gin_trgm_ops) WHERE "deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "product_batches_fefo_idx" ON "product_batches" ("store_id", "product_id", "expires_at" NULLS LAST, "received_at", "id") WHERE "quantity" > 0;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "outbox_events_pending_idx" ON "outbox_events" ("next_attempt_at", "created_at") WHERE "status" = 'PENDING';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sync_commands_conflict_idx" ON "sync_commands" ("organisation_id", "store_id", "received_at" DESC) WHERE "status" = 'CONFLICT';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION prevent_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'append-only table % cannot be modified or deleted', TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS trg_inventory_ledger_append_only ON "inventory_ledger";
--> statement-breakpoint
CREATE TRIGGER trg_inventory_ledger_append_only
BEFORE UPDATE OR DELETE ON "inventory_ledger"
FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();
--> statement-breakpoint
DROP TRIGGER IF EXISTS trg_credit_entries_append_only ON "credit_entries";
--> statement-breakpoint
CREATE TRIGGER trg_credit_entries_append_only
BEFORE UPDATE OR DELETE ON "credit_entries"
FOR EACH ROW EXECUTE FUNCTION prevent_append_only_mutation();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION enforce_stock_balance_policy()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_allow_negative boolean;
BEGIN
  SELECT allow_negative_stock
    INTO v_allow_negative
    FROM stores
   WHERE id = NEW.store_id
     AND organisation_id = NEW.organisation_id;

  IF v_allow_negative IS NULL THEN
    RAISE EXCEPTION 'store % not found for organisation %', NEW.store_id, NEW.organisation_id
      USING ERRCODE = '23503';
  END IF;

  IF NOT v_allow_negative AND (NEW.quantity_on_hand < 0 OR NEW.quantity_on_hand < NEW.quantity_reserved) THEN
    RAISE EXCEPTION 'negative or under-reserved stock not permitted when allow_negative_stock=false (store=%, product=%)', NEW.store_id, NEW.product_id
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS trg_stock_balances_policy ON "stock_balances";
--> statement-breakpoint
CREATE TRIGGER trg_stock_balances_policy
BEFORE INSERT OR UPDATE ON "stock_balances"
FOR EACH ROW EXECUTE FUNCTION enforce_stock_balance_policy();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'organisations',
    'stores',
    'users',
    'memberships',
    'device_registrations',
    'categories',
    'products',
    'unit_conversions',
    'suppliers',
    'product_batches',
    'stock_balances',
    'stock_transfers',
    'purchase_orders',
    'customers'
  ] LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%I_updated_at ON %I', tbl, tbl);
    EXECUTE format('CREATE TRIGGER trg_%I_updated_at BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', tbl, tbl);
  END LOOP;
END;
$$;
--> statement-breakpoint
-- DEV/CI ONLY: ensures local/CI least-privilege app role exists when init.sql was not mounted.
-- Production must pre-provision the kirana role out-of-band with a strong secret password.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kirana') THEN
    CREATE ROLE kirana WITH LOGIN PASSWORD 'kirana_dev';
  END IF;
END;
$$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO kirana;
--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO kirana;
--> statement-breakpoint
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO kirana;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO kirana;
--> statement-breakpoint
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO kirana;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON "inventory_ledger" FROM kirana;
--> statement-breakpoint
REVOKE UPDATE, DELETE ON "credit_entries" FROM kirana;
