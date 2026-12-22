# KiranaOS — Offline Sync, Concurrency & Inventory Ledger Spec

> **Status:** Authoritative design spec for reliability core (implemented in Milestones 2–4). Referenced by [DATA-MODEL.md](./DATA-MODEL.md), [API-CONTRACT.md](./API-CONTRACT.md), and [TEST-PLAN.md](./TEST-PLAN.md).

---

## 1. Ledger Semantics (NOT Full Event Sourcing)

`inventory_ledger` is an **append-only audit ledger** paired with a **transactional `stock_balances` projection** (and physical `product_batches` rows).

This is **deliberately NOT full event sourcing**:
- Current stock queries read `stock_balances` directly in O(1) — never by replaying ledger history.
- There are no event-sourced aggregate streams, snapshots, or schema upcasters.
- `inventory_ledger` provides immutable audit provenance (`UPDATE`/`DELETE` revoked + trigger-blocked), dispute forensics, and reconciliation truth (`SUM(quantity_delta)`).

Every stock-mutating transaction updates `product_batches`, `stock_balances`, `inventory_ledger`, and `outbox_events` inside **one PostgreSQL ACID transaction**.

---

## 2. Money, Tax Rounding & Unit Conversion Rules

### 2.1 Integer Minor Units
- Stored as `BIGINT` (`*_minor`) paired with org `currency CHAR(3)` (e.g., `₹52.50` → `5250` paise).
- All calculations in `packages/domain` use JS `BigInt` — zero floating-point `number` math.
- Server always looks up authoritative `products.selling_price_minor` and `products.tax_rate_bps`. Client totals are ignored.

### 2.2 Tax Rounding Rule (Explicit Choice)
**Per-line commercial half-up rounding** using `tax_rate_bps` (`0..10000`, e.g., `500` = 5%):

- **Tax-Exclusive (`tax_mode = 'EXCLUSIVE'`):**
  - `line_net = roundHalfUp(unit_price_minor * qty_scaled / 10000) - line_discount_minor`
  - `line_tax = (line_net * BigInt(tax_rate_bps) + 5000n) / 10000n`
  - `line_total = line_net + line_tax`
- **Tax-Inclusive MRP (`tax_mode = 'INCLUSIVE'`, common Indian retail):**
  - `line_gross = roundHalfUp(unit_price_minor * qty_scaled / 10000) - line_discount_minor`
  - `line_tax = (line_gross * BigInt(tax_rate_bps) + BigInt(10000 + tax_rate_bps) / 2n) / BigInt(10000 + tax_rate_bps)`
  - `line_net = line_gross - line_tax` (`line_net + line_tax === line_gross` exactly to 1 paisa)
  - `line_total = line_gross`
- **Invoice totals:** `subtotal = SUM(gross or net)`, `tax = SUM(line_tax)`, `total = SUM(line_total)`.

**Why per-line half-up?** Matches Indian retail GST receipt line sums, avoids rounding mismatch when refunding/voiding a single line, and is deterministic across server/worker/tests.

### 2.3 Unit Conversions (`NUMERIC(18,4)`)
- Every product declares one canonical `base_unit` (`pcs | g | kg | ml | l | pack`).
- Quantities are stored in PostgreSQL as `NUMERIC(18,4)` (exact fixed-scale decimal, scaled by `10_000n` in `packages/domain`).
- Input regex: `/^\d+(\.\d{1,4})?$/`, strictly `> 0` for sales/purchases.
- Conversion formula: `qty_base = qty_input * unit_conversions.factor_to_base`.
  - Example A: Rice `base_unit = 'kg'`, input `500 g` (`factor_to_base = 0.001000`) → `0.5000 kg`.
  - Example B: Oil `base_unit = 'l'`, input `250 ml` (`factor_to_base = 0.001000`) → `0.2500 l`.
  - Example C: Eggs `base_unit = 'pcs'`, `allow_fractional = false`, input `1 dozen` (`factor_to_base = 12.000000`) → `12.0000 pcs`.
- **Rejection rules:**
  - If `allow_fractional = false` and `qty_base` has non-zero fractional part → `422 INVALID_UNIT_CONVERSION`.
  - If `qty_input * factor_to_base` yields non-zero digits beyond 4 decimal places → `422 INVALID_UNIT_CONVERSION` (never silently truncate).

---

## 3. Concurrency, Row Locking & Deadlock Prevention

**Strategy:** Pessimistic row locks in deterministic sorted order **plus** `version` increment (hybrid; see ADR-003 in [DECISIONS.md](./DECISIONS.md)).

### Lock Ordering Rule (Strict)
1. **Single-store mutation** (sale, purchase receive, adjustment): deduplicate product IDs, sort **`product_id ASC`**, execute:
   ```sql
   -- Ensure missing stock_balances row exists first (race-safe)
   INSERT INTO stock_balances (organisation_id, store_id, product_id, quantity_on_hand, quantity_reserved, version)
   VALUES ($orgId, $storeId, $productId, 0, 0, 1)
   ON CONFLICT (store_id, product_id) DO NOTHING;

   SELECT id, product_id, quantity_on_hand, quantity_reserved, version
   FROM stock_balances
   WHERE organisation_id = $orgId AND store_id = $storeId AND product_id = ANY($sortedIds)
   ORDER BY product_id ASC
   FOR UPDATE;
   ```
2. **Cross-store transfer** (e.g., Store A → Store B): sort `(store_id, product_id)` pairs **`store_id ASC, product_id ASC`** before `FOR UPDATE`. Prevents AB-BA deadlocks when Store A→B and B→A transfers run simultaneously.
3. **Credit sales / repayments:** lock `customers` row (`SELECT ... FROM customers WHERE organisation_id = $1 AND id = $2 FOR UPDATE`) **after** stock locks, always in fixed order: `idempotency_keys` → `stock_balances` → `product_batches` → `customers`.
4. **Why not pure optimistic locking retries?** Under 100 concurrent sales for one fast-moving SKU, pure `UPDATE ... WHERE version = $v` causes 99 rollbacks + retry storms/livelock. `FOR UPDATE` queues waiters cleanly in PostgreSQL and commits in sub-ms sequence; `version = version + 1` still detects stale admin edits and enriches conflict diagnostics.
5. **Transaction timeouts:** Set local `SET LOCAL lock_timeout = '3000ms'` and `SET LOCAL statement_timeout = '5000ms'`; map SQLSTATE `55P03` (lock timeout) / `40P01` (unexpected deadlock) to `503`/`409 RETRYABLE_LOCK_CONFLICT` with short jittered retry max 2 attempts.

---

## 4. Stock Reservation & Negative-Stock Policy

- **Available sellable stock:** `quantity_on_hand - quantity_reserved` (further capped by non-expired batch qty when `track_expiry = true`).
- **`quantity_reserved`:** reserved for `DRAFT`/confirmed pending dispatches or future held carts; `CHECK (quantity_reserved >= 0)`.
- **Default policy (`stores.allow_negative_stock = false`):**
  - Enforced in **both** the locked sale/transfer/adjustment transaction **and** a PostgreSQL `BEFORE INSERT OR UPDATE` trigger on `stock_balances` (raises SQLSTATE `23514` if `quantity_on_hand < 0` or `quantity_on_hand < quantity_reserved`).
  - Online sale exceeding available stock returns `409 INSUFFICIENT_STOCK`.
  - Offline sale exceeding available stock on reconnect returns **`CONFLICT`** — **never** creates negative stock silently.
- **Owner opt-in (`stores.allow_negative_stock = true`):**
  - Disabled by default; changing it logs an audited notification to `OWNER`.
  - `product_batches.quantity` **still** enforces `CHECK (quantity >= 0)` (physical batches can never be negative).
  - Any shortfall beyond existing batch quantities is deducted from `stock_balances.quantity_on_hand` (going negative) and recorded in `inventory_ledger` with `batch_id = NULL` and `reason = 'BACKORDER_DEFICIT'`. Next purchase receipt reconciles balance automatically.

---

## 5. Batch Selection Policy (FEFO / FIFO)

Store local date: `store_local_date = (NOW() AT TIME ZONE stores.timezone)::date`.

1. **Expiry-tracked product (`products.track_expiry = true`) → FEFO:**
   - Filter: `quantity > 0 AND (expires_at IS NULL OR expires_at > store_local_date)` (batches with `expires_at <= store_local_date` are **excluded** from normal sales — safer default for food/dairy/medicine; sellable only via Manager `CLEARANCE` or removed via `EXPIRY_WRITEOFF`).
   - Order: `ORDER BY expires_at ASC NULLS LAST, received_at ASC, id ASC FOR UPDATE`.
2. **Non-expiring product (`products.track_expiry = false`) → FIFO:**
   - Filter: `quantity > 0`.
   - Order: `ORDER BY received_at ASC, id ASC FOR UPDATE`.
3. **Multi-batch splitting:** If requested `5 pcs` spans Batch A (`2 pcs`, expires sooner) and Batch B (`10 pcs`), server deducts `2` from A and `3` from B, emitting **2 `sale_items` rows** and **2 `inventory_ledger` rows** referencing their respective `batch_id`s so margin/expiry traceability stays exact.
4. **Manual batch override:** Stock adjustments (`DAMAGE`, `EXPIRY_WRITEOFF`, `CLEARANCE`) and Manager POS clearance can target an explicit `batch_id`.

---

## 6. Inventory Reconciliation & Repair

### 6.1 Reconciliation Query (Read-Only)
Compares three sources of truth per `(store_id, product_id)`:
1. `stock_balances.quantity_on_hand`
2. `SUM(inventory_ledger.quantity_delta)`
3. `SUM(product_batches.quantity)` (meaningful when `allow_negative_stock = false` and all stock is batch-managed)

```sql
WITH ledger_sum AS (
  SELECT store_id, product_id, COALESCE(SUM(quantity_delta), 0) AS ledger_qty
  FROM inventory_ledger
  WHERE organisation_id = $1 AND ($2::uuid IS NULL OR store_id = $2)
  GROUP BY store_id, product_id
),
batch_sum AS (
  SELECT store_id, product_id, COALESCE(SUM(quantity), 0) AS batch_qty
  FROM product_batches
  WHERE organisation_id = $1 AND ($2::uuid IS NULL OR store_id = $2)
  GROUP BY store_id, product_id
)
SELECT
  sb.store_id,
  sb.product_id,
  sb.quantity_on_hand AS balance_qty,
  COALESCE(l.ledger_qty, 0) AS ledger_qty,
  COALESCE(b.batch_qty, 0) AS batch_qty,
  sb.quantity_on_hand - COALESCE(l.ledger_qty, 0) AS balance_vs_ledger_drift,
  sb.quantity_on_hand - COALESCE(b.batch_qty, 0) AS balance_vs_batch_drift
FROM stock_balances sb
LEFT JOIN ledger_sum l ON l.store_id = sb.store_id AND l.product_id = sb.product_id
LEFT JOIN batch_sum b ON b.store_id = sb.store_id AND b.product_id = sb.product_id
WHERE sb.organisation_id = $1
  AND ($2::uuid IS NULL OR sb.store_id = $2)
  AND (
    sb.quantity_on_hand <> COALESCE(l.ledger_qty, 0)
    OR (sb.quantity_on_hand >= 0 AND sb.quantity_on_hand <> COALESCE(b.batch_qty, 0))
  );
```
### 6.2 Repair Workflow
1. Run `GET /api/v1/inventory/reconciliation?storeId=` (also scheduled weekly by `reports` worker; non-zero drift raises `CRITICAL` notification).
2. **Never auto-overwrite.** `OWNER` inspects offending ledger/batch rows.
3. `POST /api/v1/inventory/reconciliation/repair` requires `Idempotency-Key`, explicit `direction` (`ALIGN_BALANCE_TO_LEDGER` or `LEDGER_CORRECTION_TO_COUNT`), and `reason`. Executes inside `FOR UPDATE` tx, appends `RECONCILIATION_REPAIR` ledger entry (or aligns projection + records audit note), and clears alert only when re-check returns `0` drift.

---

## 7. Offline Sync Protocol

### 7.1 Command ID Format & Ordering
- Exact format: **`<deviceId>-<10-digit zero-padded monotonic seq>`** — e.g., `dev_counter1-0000000123`.
  - `deviceId`: regex `^[a-z0-9_]{3,40}$`, issued via `POST /api/v1/auth/devices`.
  - `deviceSeq`: integer `1 .. 9,999,999,999`, persisted atomically in IndexedDB `sync_meta` (`nextSeq`), incremented inside the same IDB readwrite transaction that enqueues the command.
- **Why this over bare UUIDv7?**
  - Cheap Android tablets often experience offline wall-clock jumps backwards; monotonic `deviceSeq` preserves causal order independently of clock skew.
  - Server and UI detect missing sequence gaps (`122` missing before `123`) trivially.
  - Database enforces **both** `UNIQUE(organisation_id, command_id)` (global dedup) and `UNIQUE(organisation_id, device_id, device_seq)` (prevents counter reuse).

### 7.2 IndexedDB Schema (`kiranaos_offline_v1`)
> **Security rule:** Never store passwords, access JWTs, or refresh tokens in IndexedDB (see [SECURITY-AND-OPERATIONS.md](./SECURITY-AND-OPERATIONS.md)).

| Object Store | KeyPath | Indexes | Contents |
|---|---|---|---|
| `commands` | `commandId` | `by_status_seq (status, deviceSeq)` | `{ commandId, deviceId, deviceSeq, storeId, type, payload, clientCreatedAt, status, attempts, lastError, conflict, serverResult }` |
| `catalog_snapshot` | `id` | `by_barcode`, `by_sku`, `by_name` | Minimal product fields (`id, name, sku, barcode, baseUnit, allowFractional, trackExpiry, sellingPriceMinor, taxRateBps, unitConversions[]`) |
| `stock_snapshot` | `[storeId, productId]` | `by_store` | Last synced `quantityOnHand`, `quantityReserved`, `version`, `updatedAt` (advisory only!) |
| `customers_snapshot` | `id` | `by_phone`, `by_name` | `id, name, phone, creditLimitMinor, currentBalanceMinor` |
| `local_receipts` | `localRef` | `by_created` | Printable pending/synced receipt copies (wiped on explicit logout) |
| `sync_meta` | `key` | — | `deviceId`, `storeId`, `nextSeq`, `lastSyncCursor`, `lastSyncedAt` |

### 7.3 Push Protocol (`POST /api/v1/sync/commands`)
- Client sends commands sorted by `deviceSeq ASC` (batch ≤ 50).
- Each command runs in its **own** savepoint / PostgreSQL transaction so one `CONFLICT` or `REJECTED` item never rolls back valid sibling commands.
- Deduplication check inside tx:
  - Lookup `sync_commands` by `(organisation_id, command_id)`.
  - If exists and `payload_hash` matches → return `DUPLICATE` with stored `result_json` (or existing `conflict_json` if still unresolved).
  - If exists and `payload_hash` differs → return `REJECTED` (`COMMAND_ID_PAYLOAD_MISMATCH`).
- Server outcomes:
  - `APPLIED`: committed atomically; `result` contains authoritative receipt/payment snapshot.
  - `DUPLICATE`: previously processed; no side effect executed.
  - `CONFLICT`: business invariant failed on reconnect (e.g., `INSUFFICIENT_STOCK`, `CREDIT_LIMIT_EXCEEDED`, `EXPIRED_STOCK_ONLY`, `PRICE_CHANGED_OVER_THRESHOLD`). Persisted in `sync_commands` with `status = 'CONFLICT'` and exact `conflict` object:
    ```json
    {
      "code": "INSUFFICIENT_STOCK",
      "message": "Only 2.0000 sellable units remain for p2 (requested 5.0000).",
      "expected": { "productId": "p2", "requestedQty": "5.0000", "expectedAvailableMin": "5.0000" },
      "actual": { "productId": "p2", "availableSellableQty": "2.0000", "expiredExcludedQty": "1.0000", "balanceVersion": 19 },
      "suggestedResolutions": ["ADJUST_QTY", "PARTIAL", "VOID", "OVERRIDE"]
    }
    ```
  - `REJECTED`: permanent validation/schema/permission error (`VALIDATION_ERROR`, `FORBIDDEN`, `PRODUCT_ARCHIVED`). Never auto-retried.
- **Note on `CONFLICT` ordering:** Later commands in the batch for **unrelated** products proceed normally; later commands referencing the **same** conflicted product/customer still run against real server stock (no cascading fake assumptions).

### 7.4 Offline Command Lifecycle

```mermaid
stateDiagram-v2
  [*] --> LOCAL_QUEUED : "Enqueue in IDB (offline)"
  LOCAL_QUEUED --> IN_FLIGHT : "Online flush (deviceSeq ASC)"
  IN_FLIGHT --> LOCAL_QUEUED : "Network/5xx error (backoff)"
  IN_FLIGHT --> APPLIED : "Committed on server"
  IN_FLIGHT --> DUPLICATE : "Already committed (idempotent)"
  IN_FLIGHT --> REJECTED : "Invalid / unauthorized"
  IN_FLIGHT --> CONFLICT : "Stock / credit / expiry invariant"
  CONFLICT --> RESOLVED : "User action (ADJUST_QTY / PARTIAL / VOID / OVERRIDE)"
```

### 7.5 Conflict Resolution UI Actions (`POST /api/v1/sync/conflicts/:commandId/resolve`)
| Action | Allowed Roles | Server Behavior |
|---|---|---|
| `ADJUST_QTY` | `CASHIER` (own), `MANAGER`, `OWNER` | Re-submits sale with reduced qty `<= available`; records `resolution_action` |
| `PARTIAL` | `CASHIER` (own), `MANAGER`, `OWNER` | Sells currently available qty immediately; flags remainder as unfulfilled note for customer follow-up |
| `VOID` | `CASHIER` (own), `MANAGER`, `OWNER` | Marks command cancelled with reason; zero inventory effect |
| `OVERRIDE` | `MANAGER`, `OWNER` only | Requires explicit `reason`; permitted only if store `allow_negative_stock = true` (or credit limit override / clearance batch override) — **never** silently creates negative stock on strict store |

### 7.6 Pull Protocol (`GET /api/v1/sync/changes?storeId=&cursor=`)
- **Opaque cursor:** base64url `{ t: "<ISO updated_at>", id: "<uuid>" }` over deterministic keyset `(updated_at, id)`.
- **Initial bootstrap (`cursor` omitted):** returns active catalog, unit conversions, store `stock_balances`, active `customers` + `serverWatermark`.
- **Incremental delta:** returns rows changed since cursor (`updated_at > cursor.t OR (updated_at = cursor.t AND id > cursor.id)`), including soft-deleted tombstones (`deletedAt != null`) so offline clients purge archived products from POS search.
- Client commits received deltas + new `lastSyncCursor` atomically into IndexedDB.
- Note: client never overwrites local `LOCAL_QUEUED` command reservations when applying `stock_snapshot`; UI renders `serverQty - pendingLocalQty` with label `"Est. offline"`.
