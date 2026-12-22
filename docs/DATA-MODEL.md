# KiranaOS — Data Model

> **Status:** Planned PostgreSQL 16 schema (Drizzle ORM migrations not yet generated). Extends [kiranaos-prd-techspec.md](./kiranaos-prd-techspec.md) with `organisation_id` tenant scoping on every tenant-owned table, integer minor-unit money, fixed-scale quantities, missing PRD tables, composite FKs, and DB-level invariants.

---

## 1. Global Conventions

- **Primary Keys:** `id UUID PRIMARY KEY DEFAULT gen_random_uuid()`.
- **Timestamps:** `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT now()`. Financial/ledger tables (`inventory_ledger`, `credit_entries`, `credit_payments`, `sales`, `sale_items`, `purchase_items`) omit `updated_at` / `deleted_at` where immutable.
- **Tenant & Store Scope:** Every tenant-owned table carries `organisation_id UUID NOT NULL` (even when `store_id` is present) so tenant filtering and composite FKs `(organisation_id, ...)` structurally block cross-org joins.
- **Money:** Strictly `BIGINT` integer minor units (`*_minor BIGINT`, e.g., paise for `INR`) + `currency CHAR(3)` on `organisations` and transactional headers. Never `FLOAT`/`DOUBLE`.
- **Quantities:** `NUMERIC(18,4)` in the product's canonical `base_unit` (see ADR-002 in [DECISIONS.md](./DECISIONS.md)). Transferred as decimal strings in JSON.
- **Tax Rates:** Basis points `INTEGER` (`0..10000`, e.g., `500` = 5.00%, `1800` = 18.00%).
- **Soft Delete:** `deleted_at TIMESTAMPTZ NULL` only on master/reference entities (`stores`, `categories`, `products`, `suppliers`, `customers`). Never delete ledger or transaction rows.
- **Extensions:** `pgcrypto` (if needed for UUIDs; PG 16 has built-in `gen_random_uuid()`), `pg_trgm` (fuzzy SKU/name search), `citext` (case-insensitive unique emails).

> **Important:** `inventory_ledger` is an **append-only audit ledger** paired with the transactional `stock_balances` projection — **not** a full event-sourcing architecture.

---

## 2. Entity-Relationship Overview

```mermaid
erDiagram
  organisations ||--o{ stores : "owns"
  organisations ||--o{ memberships : "scopes"
  users ||--o{ memberships : "has"
  users ||--o{ refresh_sessions : "rotates"
  stores ||--o{ stock_balances : "tracks"
  stores ||--o{ product_batches : "holds"
  organisations ||--o{ categories : "groups"
  categories ||--o{ products : "classifies"
  products ||--o{ unit_conversions : "converts"
  products ||--o{ stock_balances : "summarizes"
  products ||--o{ product_batches : "batches"
  products ||--o{ inventory_ledger : "audits"
  suppliers ||--o{ purchase_orders : "supplies"
  purchase_orders ||--o{ purchase_receipts : "receives"
  purchase_receipts ||--o{ purchase_items : "contains"
  stores ||--o{ sales : "records"
  sales ||--o{ sale_items : "contains"
  customers ||--o{ credit_entries : "owes"
  customers ||--o{ credit_payments : "repays"
  stores ||--o{ stock_transfers : "sends_or_receives"
  stock_transfers ||--o{ stock_transfer_items : "moves"
  stores ||--o{ stock_adjustments : "adjusts"
  stock_adjustments ||--o{ stock_adjustment_items : "lines"
```

---

## 3. Schema Specification

### 3.1 Tenancy, Auth & Devices

#### `organisations`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK |
| `name` | `VARCHAR(120)` | NO | |
| `slug` | `VARCHAR(80)` | NO | UNIQUE (`^[a-z0-9-]+$`) |
| `currency` | `CHAR(3)` | NO | `'INR'` (ISO 4217 uppercase) |
| `tax_mode` | `VARCHAR(16)` | NO | `'EXCLUSIVE'` (`EXCLUSIVE \| INCLUSIVE`) |
| `timezone` | `VARCHAR(64)` | NO | `'Asia/Kolkata'` (IANA) |
| `business_hours_json` | `JSONB` | NO | `'{}'` |
| `status` | `VARCHAR(20)` | NO | `'ACTIVE'` (`ACTIVE \| SUSPENDED`) |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

#### `stores`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK; UNIQUE `(organisation_id, id)` for composite FKs |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `code` | `VARCHAR(24)` | NO | UNIQUE `(organisation_id, code)` |
| `name` | `VARCHAR(120)` | NO | |
| `address` | `TEXT` | YES | |
| `timezone` | `VARCHAR(64)` | NO | Inherits org timezone if omitted |
| `allow_negative_stock` | `BOOLEAN` | NO | `false` — enforced by transaction + trigger |
| `active` | `BOOLEAN` | NO | `true` |
| `deleted_at` | `TIMESTAMPTZ` | YES | Soft delete |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

#### `users`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK |
| `email` | `CITEXT` | NO | UNIQUE |
| `password_hash` | `TEXT` | NO | Argon2id PHC string |
| `full_name` | `VARCHAR(120)` | NO | |
| `phone` | `VARCHAR(24)` | YES | Masked in logs |
| `is_platform_admin` | `BOOLEAN` | NO | `false` |
| `status` | `VARCHAR(20)` | NO | `'ACTIVE'` (`ACTIVE \| INVITED \| SUSPENDED`) |
| `last_login_at` | `TIMESTAMPTZ` | YES | |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

#### `memberships`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `user_id` | `UUID` | NO | FK → `users(id)` |
| `store_id` | `UUID` | YES | Composite FK → `stores(organisation_id, id)`; `NULL` for org-wide roles (`OWNER`, `ACCOUNTANT`) |
| `role` | `VARCHAR(24)` | NO | `OWNER \| MANAGER \| CASHIER \| INVENTORY_CLERK \| ACCOUNTANT` |
| `status` | `VARCHAR(20)` | NO | `'ACTIVE'` (`INVITED \| ACTIVE \| REVOKED`) |
| `invited_by` | `UUID` | YES | FK → `users(id)` |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

Constraint: `CHECK ((role IN ('OWNER','ACCOUNTANT') AND store_id IS NULL) OR (role IN ('MANAGER','CASHIER','INVENTORY_CLERK') AND store_id IS NOT NULL))` (managers assigned multiple stores get one row per store). Unique index: `(organisation_id, user_id, COALESCE(store_id, '00000000-0000-0000-0000-000000000000'::uuid))`.

#### `refresh_sessions`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK (also JWT `sid`) |
| `user_id` | `UUID` | NO | FK → `users(id)` ON DELETE CASCADE |
| `family_id` | `UUID` | NO | Token rotation family; reuse revokes entire family |
| `token_hash` | `CHAR(64)` | NO | UNIQUE; HMAC-SHA256(pepper, opaque token) |
| `device_id` | `VARCHAR(64)` | YES | Linked POS device if any |
| `user_agent` | `VARCHAR(255)` | YES | |
| `ip_hash` | `CHAR(64)` | YES | SHA-256 salted hash (no raw IP retention) |
| `expires_at` | `TIMESTAMPTZ` | NO | |
| `revoked_at` | `TIMESTAMPTZ` | YES | |
| `replaced_by_id` | `UUID` | YES | FK → `refresh_sessions(id)` |
| `created_at` | `TIMESTAMPTZ` | NO | `now()` |

#### `device_registrations`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `store_id` | `UUID` | NO | Composite FK → `stores(organisation_id, id)` |
| `device_id` | `VARCHAR(40)` | NO | UNIQUE `(organisation_id, device_id)`; prefix of `command_id` |
| `label` | `VARCHAR(80)` | NO | e.g., `"Counter-1 Tablet"` |
| `last_seq_seen` | `BIGINT` | NO | `0` |
| `last_sync_at` | `TIMESTAMPTZ` | YES | |
| `status` | `VARCHAR(16)` | NO | `'ACTIVE'` (`ACTIVE \| REVOKED`) |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

---

### 3.2 Catalogue & Suppliers

#### `categories`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK; UNIQUE `(organisation_id, id)` |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `parent_id` | `UUID` | YES | Composite FK → `categories(organisation_id, id)` |
| `name` | `VARCHAR(80)` | NO | UNIQUE `(organisation_id, lower(name))` where `deleted_at IS NULL` |
| `slug` | `VARCHAR(80)` | NO | |
| `active` | `BOOLEAN` | NO | `true` |
| `deleted_at` | `TIMESTAMPTZ` | YES | |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

#### `products`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK; UNIQUE `(organisation_id, id)` |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `category_id` | `UUID` | YES | Composite FK → `categories(organisation_id, id)` |
| `name` | `VARCHAR(160)` | NO | Trigram indexed |
| `sku` | `VARCHAR(64)` | NO | UNIQUE `(organisation_id, sku)` WHERE `deleted_at IS NULL` |
| `barcode` | `VARCHAR(64)` | YES | UNIQUE `(organisation_id, barcode)` WHERE `barcode IS NOT NULL AND deleted_at IS NULL` |
| `base_unit` | `VARCHAR(16)` | NO | `'pcs' \| 'g' \| 'kg' \| 'ml' \| 'l' \| 'pack'` |
| `allow_fractional` | `BOOLEAN` | NO | `false` (`true` for loose rice/oil/etc.) |
| `track_expiry` | `BOOLEAN` | NO | `false` (selects FEFO vs FIFO) |
| `cost_price_minor` | `BIGINT` | NO | `CHECK (cost_price_minor >= 0)` (latest/default cost per `base_unit`) |
| `selling_price_minor` | `BIGINT` | NO | `CHECK (selling_price_minor >= 0)` (per `base_unit`) |
| `tax_rate_bps` | `INTEGER` | NO | `0`; `CHECK (tax_rate_bps BETWEEN 0 AND 10000)` |
| `reorder_level` | `NUMERIC(18,4)` | NO | `0`; `CHECK (reorder_level >= 0)` |
| `active` | `BOOLEAN` | NO | `true` |
| `version` | `INTEGER` | NO | `1` (optimistic check on catalog edits) |
| `deleted_at` | `TIMESTAMPTZ` | YES | |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

#### `unit_conversions`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `product_id` | `UUID` | NO | Composite FK → `products(organisation_id, id)` |
| `unit_code` | `VARCHAR(16)` | NO | e.g., `'kg'`, `'dozen'`, `'carton'` (UNIQUE `(organisation_id, product_id, unit_code)`) |
| `factor_to_base` | `NUMERIC(18,6)` | NO | `CHECK (factor_to_base > 0)` (e.g., `12.000000` for dozen→pcs, `0.001000` for g→kg) |
| `barcode` | `VARCHAR(64)` | YES | Optional pack barcode; UNIQUE `(organisation_id, barcode)` partial |
| `is_default_purchase_unit` | `BOOLEAN` | NO | `false` |
| `is_default_sale_unit` | `BOOLEAN` | NO | `false` |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

#### `suppliers`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK; UNIQUE `(organisation_id, id)` |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `name` | `VARCHAR(140)` | NO | |
| `contact_name` | `VARCHAR(100)` | YES | |
| `phone` | `VARCHAR(24)` | YES | |
| `email` | `CITEXT` | YES | |
| `address` | `TEXT` | YES | |
| `active` | `BOOLEAN` | NO | `true` |
| `deleted_at` | `TIMESTAMPTZ` | YES | |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

#### `product_suppliers`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `product_id` | `UUID` | NO | Composite FK → `products(organisation_id, id)` |
| `supplier_id` | `UUID` | NO | Composite FK → `suppliers(organisation_id, id)` |
| `supplier_sku` | `VARCHAR(64)` | YES | |
| `last_unit_cost_minor` | `BIGINT` | YES | `CHECK (last_unit_cost_minor >= 0)` |
| `lead_time_days` | `INTEGER` | YES | `CHECK (lead_time_days >= 0)` |
| `is_primary` | `BOOLEAN` | NO | `false` |
| `created_at` | `TIMESTAMPTZ` | NO | PK `(organisation_id, product_id, supplier_id)` |

---

### 3.3 Inventory, Batches, Transfers & Adjustments

#### `product_batches`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK; UNIQUE `(organisation_id, store_id, product_id, id)` |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `store_id` | `UUID` | NO | Composite FK → `stores(organisation_id, id)` |
| `product_id` | `UUID` | NO | Composite FK → `products(organisation_id, id)` |
| `batch_number` | `VARCHAR(64)` | NO | UNIQUE `(store_id, product_id, batch_number)` |
| `quantity` | `NUMERIC(18,4)` | NO | `CHECK (quantity >= 0)` — physical remaining qty |
| `unit_cost_minor` | `BIGINT` | NO | `CHECK (unit_cost_minor >= 0)` |
| `expires_at` | `DATE` | YES | Required if product `track_expiry = true` (app + optional trigger) |
| `received_at` | `TIMESTAMPTZ` | NO | `now()` (FIFO tie-breaker) |
| `source_receipt_item_id` | `UUID` | YES | Provenance |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

#### `stock_balances` *(Transactional Projection)*
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `store_id` | `UUID` | NO | Composite FK → `stores(organisation_id, id)` |
| `product_id` | `UUID` | NO | Composite FK → `products(organisation_id, id)` |
| `quantity_on_hand` | `NUMERIC(18,4)` | NO | `0`; negative guarded by policy trigger |
| `quantity_reserved` | `NUMERIC(18,4)` | NO | `0`; `CHECK (quantity_reserved >= 0)` |
| `version` | `BIGINT` | NO | `1` (incremented on every mutation) |
| `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

UNIQUE `(store_id, product_id)`.

#### `inventory_ledger` *(Append-Only Audit Ledger)*
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `store_id` | `UUID` | NO | Composite FK → `stores(organisation_id, id)` |
| `product_id` | `UUID` | NO | Composite FK → `products(organisation_id, id)` |
| `batch_id` | `UUID` | YES | FK → `product_batches(id)` (`NULL` only on negative-stock deficit or non-batched legacy/opening correction) |
| `event_type` | `VARCHAR(32)` | NO | `PURCHASE_RECEIPT \| SALE \| SALE_VOID \| TRANSFER_OUT \| TRANSFER_IN \| ADJUSTMENT \| EXPIRY_WRITEOFF \| CLEARANCE_SALE \| RECONCILIATION_REPAIR \| OPENING_STOCK` |
| `quantity_delta` | `NUMERIC(18,4)` | NO | `CHECK (quantity_delta <> 0)` |
| `unit_cost_minor` | `BIGINT` | YES | Snapshot for valuation |
| `reference_type` | `VARCHAR(32)` | NO | `PURCHASE_RECEIPT \| SALE \| STOCK_TRANSFER \| STOCK_ADJUSTMENT \| RECONCILIATION` |
| `reference_id` | `UUID` | NO | |
| `actor_id` | `UUID` | NO | FK → `users(id)` |
| `command_id` | `VARCHAR(64)` | YES | Set for offline/idempotent command trace |
| `reason` | `TEXT` | YES | Mandatory for adjustments/overrides |
| `created_at` | `TIMESTAMPTZ` | NO | `now()` (immutable — NO `updated_at`) |

#### `stock_adjustments` & `stock_adjustment_items`
`stock_adjustments`: `id`, `organisation_id`, `store_id`, `reason_code` (`DAMAGE | EXPIRY_WRITEOFF | SHRINKAGE | CYCLE_COUNT | OPENING_STOCK | CLEARANCE | RECONCILIATION_REPAIR`), `notes TEXT`, `status` (`COMMITTED | VOIDED` — direct commit for single-step MVP), `actor_id`, `approved_by UUID NULL`, `command_id VARCHAR(64) NULL`, `created_at`.
`stock_adjustment_items`: `id`, `organisation_id`, `adjustment_id` (FK), `product_id`, `batch_id UUID NULL`, `quantity_delta NUMERIC(18,4) NOT NULL CHECK (quantity_delta <> 0)`, `counted_quantity NUMERIC(18,4) NULL`, `unit_cost_minor BIGINT NULL`.

#### `stock_transfers` & `stock_transfer_items`
`stock_transfers`: `id`, `organisation_id`, `transfer_number VARCHAR(32)` (UNIQUE per org), `from_store_id UUID NOT NULL`, `to_store_id UUID NOT NULL`, `status VARCHAR(24)` (`DRAFT | DISPATCHED | PARTIALLY_RECEIVED | RECEIVED | CANCELLED`), `notes TEXT`, `requested_by UUID`, `dispatched_by UUID NULL`, `received_by UUID NULL`, `dispatched_at TIMESTAMPTZ NULL`, `received_at TIMESTAMPTZ NULL`, `command_id VARCHAR(64) NULL`, `created_at`, `updated_at`. `CHECK (from_store_id <> to_store_id)`.
`stock_transfer_items`: `id`, `organisation_id`, `transfer_id` (FK), `product_id`, `source_batch_id UUID NULL`, `dest_batch_id UUID NULL`, `quantity_requested NUMERIC(18,4) CHECK (> 0)`, `quantity_dispatched NUMERIC(18,4) DEFAULT 0 CHECK (>= 0)`, `quantity_received NUMERIC(18,4) DEFAULT 0 CHECK (>= 0)`, `unit_cost_minor BIGINT NOT NULL CHECK (>= 0)`, `CHECK (quantity_received <= quantity_dispatched)`.

---

### 3.4 Purchases

#### `purchase_orders`, `purchase_order_items`, `purchase_receipts`, `purchase_items`
- `purchase_orders`: `id`, `organisation_id`, `store_id`, `supplier_id`, `po_number VARCHAR(32)` (UNIQUE per org), `status` (`DRAFT | ORDERED | PARTIALLY_RECEIVED | RECEIVED | CANCELLED`), `currency CHAR(3)`, `expected_total_minor BIGINT NOT NULL DEFAULT 0`, `notes TEXT`, `created_by UUID`, `ordered_at TIMESTAMPTZ NULL`, `created_at`, `updated_at`.
- `purchase_order_items`: `id`, `organisation_id`, `purchase_order_id` (FK), `product_id`, `input_unit VARCHAR(16)`, `input_quantity NUMERIC(18,4) CHECK (> 0)`, `ordered_qty_base NUMERIC(18,4) CHECK (> 0)`, `received_qty_base NUMERIC(18,4) NOT NULL DEFAULT 0 CHECK (>= 0)`, `unit_cost_minor BIGINT NOT NULL CHECK (>= 0)`, `tax_rate_bps INTEGER NOT NULL`, `CHECK (received_qty_base <= ordered_qty_base)`.
- `purchase_receipts`: `id`, `organisation_id`, `store_id`, `supplier_id`, `purchase_order_id UUID NULL` (FK; nullable for walk-in direct receipt), `invoice_number VARCHAR(64) NULL`, `invoice_file_id UUID NULL` (FK → `uploaded_files`), `status` (`RECEIVED | VOIDED`), `currency CHAR(3)`, `subtotal_minor BIGINT`, `tax_minor BIGINT`, `total_amount_minor BIGINT`, `received_by UUID`, `received_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `created_at`.
- `purchase_items`: `id`, `organisation_id`, `receipt_id` (FK), `product_id`, `batch_id` (FK → `product_batches`), `input_unit VARCHAR(16)`, `input_quantity NUMERIC(18,4)`, `quantity NUMERIC(18,4) CHECK (> 0)` (base unit), `unit_cost_minor BIGINT CHECK (>= 0)`, `tax_rate_bps INTEGER`, `tax_minor BIGINT`, `line_total_minor BIGINT`.

---

### 3.5 Sales & Customer Credit

#### `customers`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK; UNIQUE `(organisation_id, id)` |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `name` | `VARCHAR(140)` | NO | |
| `phone` | `VARCHAR(24)` | YES | UNIQUE `(organisation_id, phone)` partial where non-null |
| `address` | `TEXT` | YES | |
| `credit_limit_minor` | `BIGINT` | NO | `0`; `CHECK (credit_limit_minor >= 0)` |
| `current_balance_minor` | `BIGINT` | NO | `0`; transactional projection updated atomically with `credit_entries` (`>0` means customer owes shop) |
| `active` | `BOOLEAN` | NO | `true` |
| `deleted_at` | `TIMESTAMPTZ` | YES | |
| `created_at` / `updated_at` | `TIMESTAMPTZ` | NO | `now()` |

#### `sales` & `sale_items`
- `sales`: `id`, `organisation_id`, `store_id`, `receipt_number VARCHAR(32)` (UNIQUE per store), `cashier_id UUID`, `customer_id UUID NULL`, `status` (`COMPLETED | VOIDED`), `payment_method` (`CASH | CREDIT | DIGITAL_MOCK | SPLIT`), `payment_status` (`PAID | PARTIAL | UNPAID | REFUNDED`), `currency CHAR(3)`, `subtotal_minor BIGINT`, `discount_minor BIGINT DEFAULT 0`, `tax_minor BIGINT`, `total_amount_minor BIGINT`, `amount_paid_minor BIGINT`, `amount_credit_minor BIGINT`, `tax_mode VARCHAR(16)`, `command_id VARCHAR(64) NULL`, `offline_created_at TIMESTAMPTZ NULL`, `override_by UUID NULL`, `override_reason TEXT NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`.
  - Check: `subtotal_minor - discount_minor + CASE WHEN tax_mode='EXCLUSIVE' THEN tax_minor ELSE 0 END = total_amount_minor` AND `amount_paid_minor + amount_credit_minor = total_amount_minor`.
- `sale_items`: `id`, `organisation_id`, `sale_id` (FK), `product_id`, `batch_id UUID NULL` (FK → `product_batches`), `input_unit VARCHAR(16)`, `input_quantity NUMERIC(18,4)`, `quantity NUMERIC(18,4) CHECK (> 0)` (base unit; split across multiple `sale_items` rows when a line draws from 2 FEFO batches!), `unit_price_minor BIGINT CHECK (>= 0)`, `discount_minor BIGINT DEFAULT 0`, `tax_rate_bps INTEGER`, `tax_minor BIGINT`, `line_total_minor BIGINT`.

#### `credit_entries` *(Append-Only)* & `credit_payments`
- `credit_entries`: `id`, `organisation_id`, `customer_id` (composite FK), `store_id` (composite FK), `sale_id UUID NULL`, `payment_id UUID NULL`, `type` (`SALE_DEBIT | REPAYMENT | VOID_CREDIT | MANUAL_ADJUSTMENT`), `amount_minor BIGINT NOT NULL CHECK (amount_minor <> 0)` (`+` increases owed, `-` reduces owed), `balance_after_minor BIGINT NOT NULL`, `actor_id UUID`, `notes TEXT NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`.
- `credit_payments`: `id`, `organisation_id`, `store_id`, `customer_id`, `amount_minor BIGINT NOT NULL CHECK (amount_minor > 0)`, `method` (`CASH | DIGITAL_MOCK`), `reference_note VARCHAR(120) NULL`, `received_by UUID`, `command_id VARCHAR(64) NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`.

---

### 3.6 Sync, Reliability, Files & Notifications

#### `sync_commands`
| Column | Type | Null | Default / Notes |
|---|---|---|---|
| `id` | `UUID` | NO | PK |
| `organisation_id` | `UUID` | NO | FK → `organisations(id)` |
| `store_id` | `UUID` | NO | Composite FK → `stores(organisation_id, id)` |
| `device_id` | `VARCHAR(40)` | NO | |
| `device_seq` | `BIGINT` | NO | `CHECK (device_seq >= 1)` |
| `command_id` | `VARCHAR(64)` | NO | UNIQUE `(organisation_id, command_id)` |
| `command_type` | `VARCHAR(32)` | NO | `CREATE_SALE \| CREATE_CREDIT_PAYMENT \| CREATE_STOCK_ADJUSTMENT` |
| `payload_hash` | `CHAR(64)` | NO | SHA-256 of canonicalized payload |
| `payload_json` | `JSONB` | NO | Original command |
| `status` | `VARCHAR(16)` | NO | `APPLIED \| DUPLICATE \| CONFLICT \| REJECTED \| RESOLVED` |
| `result_json` | `JSONB` | YES | Original committed result returned on `DUPLICATE` replay |
| `conflict_json` | `JSONB` | YES | Exact shape in [OFFLINE-SYNC-AND-LEDGER.md](./OFFLINE-SYNC-AND-LEDGER.md) |
| `resolved_by` | `UUID` | YES | FK → `users(id)` |
| `resolution_action` | `VARCHAR(32)` | YES | `ADJUST_QTY \| PARTIAL \| VOID \| OVERRIDE` |
| `received_at` | `TIMESTAMPTZ` | NO | `now()` |
| `applied_at` | `TIMESTAMPTZ` | YES | |
| `resolved_at` | `TIMESTAMPTZ` | YES | |

Additional UNIQUE: `(organisation_id, device_id, device_seq)`.

#### `idempotency_keys`
`id UUID PK`, `organisation_id UUID NOT NULL`, `actor_id UUID NOT NULL`, `route_key VARCHAR(120) NOT NULL`, `idem_key VARCHAR(128) NOT NULL`, `request_hash CHAR(64) NOT NULL`, `status_code SMALLINT NOT NULL`, `response_json JSONB NOT NULL`, `expires_at TIMESTAMPTZ NOT NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`. UNIQUE `(organisation_id, route_key, idem_key)`.

#### `outbox_events`
`id UUID PK`, `organisation_id UUID NOT NULL`, `store_id UUID NULL`, `event_type VARCHAR(64) NOT NULL`, `aggregate_type VARCHAR(32) NOT NULL`, `aggregate_id UUID NOT NULL`, `payload_json JSONB NOT NULL`, `status VARCHAR(16) NOT NULL DEFAULT 'PENDING'` (`PENDING | PUBLISHED | FAILED`), `attempts SMALLINT NOT NULL DEFAULT 0`, `next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now()`, `last_error TEXT NULL`, `published_at TIMESTAMPTZ NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`.

#### `notifications`
`id UUID PK`, `organisation_id UUID NOT NULL`, `store_id UUID NULL`, `user_id UUID NULL` (NULL = broadcast to store roles), `target_role VARCHAR(24) NULL`, `type VARCHAR(40) NOT NULL` (`LOW_STOCK | EXPIRING_SOON | EXPIRED_BATCH | SYNC_CONFLICT | JOB_DLQ | TRANSFER_PENDING`), `severity VARCHAR(12) NOT NULL` (`INFO | WARN | CRITICAL`), `dedup_key VARCHAR(160) NULL`, `title VARCHAR(140) NOT NULL`, `body TEXT NOT NULL`, `meta_json JSONB NOT NULL DEFAULT '{}'`, `read_at TIMESTAMPTZ NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`. Partial UNIQUE `(organisation_id, dedup_key)` WHERE `dedup_key IS NOT NULL`.

#### `uploaded_files`
`id UUID PK`, `organisation_id UUID NOT NULL`, `store_id UUID NOT NULL`, `uploaded_by UUID NOT NULL`, `purpose VARCHAR(32) NOT NULL` (`INVOICE_OCR | EXPORT_CSV`), `object_key VARCHAR(255) NOT NULL UNIQUE`, `mime_type VARCHAR(80) NOT NULL`, `size_bytes BIGINT NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 10485760)`, `sha256 CHAR(64) NOT NULL`, `ocr_status VARCHAR(20) NOT NULL DEFAULT 'NOT_REQUESTED'` (`NOT_REQUESTED | PENDING | COMPLETED | FAILED | SKIPPED`), `ocr_draft_json JSONB NULL`, `expires_at TIMESTAMPTZ NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT now()`.

#### `daily_sales_rollups` *(Async report target)*
`organisation_id`, `store_id`, `business_date DATE`, `sales_count INT`, `gross_minor BIGINT`, `discount_minor BIGINT`, `tax_minor BIGINT`, `net_minor BIGINT`, `cash_minor BIGINT`, `credit_minor BIGINT`, `digital_mock_minor BIGINT`, `computed_at TIMESTAMPTZ`. PK `(store_id, business_date)`.

---

## 4. Critical Indexes

| Table | Index | Purpose |
|---|---|---|
| `products` | `GIN (name gin_trgm_ops)` + `GIN (sku gin_trgm_ops)` WHERE `deleted_at IS NULL` | Fast fuzzy search (p95 < 300 ms target) |
| `products` | `UNIQUE (organisation_id, barcode)` WHERE `barcode IS NOT NULL AND deleted_at IS NULL` | Instant O(log n) barcode scan |
| `products` | `BTREE (organisation_id, updated_at, id)` | `GET /sync/changes` delta cursor |
| `product_batches` | `BTREE (store_id, product_id, expires_at NULLS LAST, received_at, id)` WHERE `quantity > 0` | FEFO/FIFO batch selection & expiring query |
| `stock_balances` | `UNIQUE (store_id, product_id)` | Row-lock target + fast POS availability |
| `stock_balances` | `BTREE (organisation_id, store_id, updated_at, id)` | `GET /sync/changes` stock delta cursor |
| `inventory_ledger` | `BTREE (store_id, product_id, created_at DESC, id DESC)` | Product ledger timeline + cursor pagination |
| `inventory_ledger` | `BTREE (store_id, product_id)` INCLUDE (`quantity_delta`) | Fast reconciliation SUM scan |
| `sales` | `BTREE (store_id, created_at DESC, id DESC)` | Cursor-paginated sales list & reports |
| `credit_entries` | `BTREE (organisation_id, customer_id, created_at DESC, id DESC)` | Customer ledger cursor pagination |
| `outbox_events` | `BTREE (next_attempt_at, created_at)` WHERE `status = 'PENDING'` | Zero-bloat outbox polling |
| `sync_commands` | `BTREE (organisation_id, store_id, received_at DESC)` WHERE `status = 'CONFLICT'` | Conflict review queue |
| `idempotency_keys` | `BTREE (expires_at)` | Cleanup job purge |

---

## 5. Database Triggers & Immutability

1. **Append-only guard** on `inventory_ledger` and `credit_entries`: `BEFORE UPDATE OR DELETE` trigger raises `ERRCODE = '42501'` ("append-only table"). Plus app role `kirana_app` lacks `UPDATE`/`DELETE` grants on those tables.
2. **Negative-stock policy trigger** on `stock_balances`: `BEFORE INSERT OR UPDATE` reads `stores.allow_negative_stock`; if `false` and `NEW.quantity_on_hand < 0` (or `NEW.quantity_on_hand < NEW.quantity_reserved`), raises `CHECK_VIOLATION` (`23514`). Because PostgreSQL `CHECK` cannot reference another table, this guarantees DB-level enforcement even outside app code while honoring explicit per-store opt-in (see ADR-004 in [DECISIONS.md](./DECISIONS.md)).
3. **Updated-at trigger:** sets `NEW.updated_at = now()` on mutable tables.

---

## 6. State Machines

| Entity | Allowed Transitions | Terminal |
|---|---|---|
| `purchase_orders.status` | `DRAFT → ORDERED \| CANCELLED`, `ORDERED → PARTIALLY_RECEIVED \| RECEIVED \| CANCELLED`, `PARTIALLY_RECEIVED → PARTIALLY_RECEIVED \| RECEIVED` | `RECEIVED`, `CANCELLED` |
| `stock_transfers.status` | `DRAFT → DISPATCHED \| CANCELLED`, `DISPATCHED → PARTIALLY_RECEIVED \| RECEIVED`, `PARTIALLY_RECEIVED → RECEIVED` | `RECEIVED`, `CANCELLED` |
| `sales.status` | `COMPLETED → VOIDED` (reversing ledger entries in new tx) | `VOIDED` |
| `sales.payment_status` | `UNPAID → PARTIAL \| PAID`, `PARTIAL → PAID`, `PAID\|PARTIAL\|UNPAID → REFUNDED` (on void) | `REFUNDED` |
| `sync_commands.status` | Insert as `APPLIED \| DUPLICATE \| CONFLICT \| REJECTED`; `CONFLICT → RESOLVED` (only via explicit review endpoint) | `APPLIED`, `DUPLICATE`, `REJECTED`, `RESOLVED` |
| `outbox_events.status` | `PENDING → PUBLISHED \| FAILED`, `FAILED → PENDING` (manual replay) | `PUBLISHED` |

---

## 7. Retention & Archival Policy

| Table | Active Retention | Cleanup / Archive |
|---|---|---|
| `inventory_ledger`, `credit_entries`, `sales`, `purchase_receipts` | Indefinite (7-year financial audit target) | Partition `inventory_ledger` by year (`created_at`) only when >50M rows |
| `idempotency_keys` | 7 days (configurable) | Purged daily by `cleanup` worker |
| `refresh_sessions` | 30 days post-revocation/expiry | Purged daily by `cleanup` worker |
| `outbox_events` (`PUBLISHED`) | 30 days | Purged daily by `cleanup` worker |
| `uploaded_files` (`INVOICE_OCR` unlinked) | 30 days | Object deleted from MinIO + metadata flagged |
| `uploaded_files` (`EXPORT_CSV`) | 24 hours | Object deleted from MinIO |
| `notifications` (read) | 90 days | Purged monthly |

---

## 8. Migration Strategy (Drizzle Kit)

- Schema source: `apps/api/src/db/schema/*.ts`.
- Generated forward-only SQL migrations committed in `apps/api/drizzle/*.sql`; custom triggers / `pg_trgm` / grants added via Drizzle custom migrations (`npx drizzle-kit generate --custom`).
- Two DB roles: `kirana_admin` (`DATABASE_MIGRATE_URL`, runs migrations only) and `kirana_app` (`DATABASE_URL`, DML only, no `UPDATE`/`DELETE` on `inventory_ledger` / `credit_entries`, no DDL).
- Large index builds on populated tables use `CREATE INDEX CONCURRENTLY` in non-transactional migration step.
- Expand → dual-write/backfill → contract rule for breaking column changes.
- Seeds live strictly in `apps/api/src/db/seed.ts` and refuse to run when `NODE_ENV === 'production'`.
