# KiranaOS — Product Requirements Document (PRD)

> **Status:** Spec/documentation phase (unbuilt). Condensed working contract derived from [kiranaos-prd-techspec.md](./kiranaos-prd-techspec.md), [ANTIGRAVITY-INSTRUCTIONS.md](../../ANTIGRAVITY-INSTRUCTIONS.md), and [00-build-playbook.md](../../00-build-playbook.md). Authority order: user request → source spec → Antigravity instructions → shared playbook.

---

## 1. Problem Statement & North Star

Small neighborhood shops ("kirana" stores) track inventory, supplier deliveries, expiry dates, and customer credit (*khata*) in paper notebooks or scattered chat messages. Consequences: lost sales from stockouts, cash tied up in slow/expired goods, unrecovered credit, and broken counts whenever two devices update stock at once.

**North star reliability promise:** a shopkeeper must never lose a sale, never see impossible negative stock under concurrency (unless explicitly opted in per store), and never have an offline conflict silently overwritten.

---

## 2. Goals

1. Sub-second keyboard/barcode-friendly daily inventory and POS entry.
2. Transactionally accurate stock across concurrent cashiers, transfers, and adjustments.
3. Multi-branch support under one owner organisation with strict store isolation.
4. Temporary offline operation with durable command queue and explicit conflict review.
5. Actionable low-stock and expiry alerts plus simple, explainable business reports.
6. ₹0 local operation without paid SMS, payment, map, or LLM services.

---

## 3. Users & Roles

| Role | Code | Scope | Primary Responsibilities |
|---|---|---|---|
| Owner | `OWNER` | Org-wide (all stores) | Create/configure stores, manage staff & policy (e.g., negative-stock toggle), products, full reports, store comparison, reconciliation |
| Manager | `MANAGER` | Assigned store(s) | Suppliers, purchase orders/receipts, sales, stock adjustments, inter-store transfers, conflict overrides, store reports |
| Cashier | `CASHIER` | Assigned store | Fast POS sales (cash/credit/mock-digital), permitted product lookup, receipt generation, view own shift sales, offline queue |
| Inventory Clerk | `INVENTORY_CLERK` | Assigned store | Receive deliveries, cycle counts, record stock adjustments with reason, view batches/expiry/ledger |
| Accountant | `ACCOUNTANT` | Org-wide (read + credit) | View sales/purchase reports, customer credit ledger, record/verify credit repayments, CSV financial exports |
| Platform Admin | `PLATFORM_ADMIN` | Platform-wide (audited) | Manage organisations, suspend/reactivate tenants, inspect support metadata/DLQ without editing store stock directly |

Store-scoped staff (`MANAGER`, `CASHIER`, `INVENTORY_CLERK`) cannot read or mutate other stores unless explicitly assigned multiple `memberships` rows.

---

## 4. Scope vs Non-Goals

### In Scope (MVP — Milestones 1–4)

- Auth (Argon2id, HTTP-only JWT refresh rotation), org & multi-store setup, staff invites/memberships.
- Product catalogue with SKU/barcode (org-unique), categories, base unit & unit conversions, tax bps/mode, cost/selling price, suppliers, reorder level, expiry tracking.
- Purchase orders + partial receiving, batch creation, expiry dates, append-only `inventory_ledger`, transactional `stock_balances` projection.
- Stock adjustments with explicit reason codes and inter-store transfers (state machine).
- Cashier POS sales (cash, credit, mock digital status), server-side pricing/tax calculation, FEFO/FIFO batch deduction, customer credit ledger + partial repayments.
- Offline IndexedDB command queue, `POST /sync/commands` deduplication & conflict outcomes, `GET /sync/changes` cursor pull, conflict resolution drawer UI.

### In Scope (Post-MVP — Milestones 5–6)

- Low-stock and expiry BullMQ alerts (in-app + Mailpit).
- Daily/weekly sales reports, fast/slow movers, supplier purchase history, outstanding credit, owner store comparison, CSV exports.
- Reconciliation audit/repair endpoint + UI for ledger-vs-balance-vs-batch drift.
- Optional local invoice OCR (Tesseract.js / Ollama behind `OCR_ENABLED=false`) with deterministic manual-entry fallback.
- Moving-average reorder priority suggestion (transparent formula, never black-box certainty).
- Scale seeding, k6 benchmark report, demo recording.

### Explicit Non-Goals

- Full event-sourcing replay architecture (ledger is audit-only; see [OFFLINE-SYNC-AND-LEDGER.md](./OFFLINE-SYNC-AND-LEDGER.md)).
- Real payment gateways, UPI rails, SMS/WhatsApp gateways, or paid cloud LLM APIs.
- Statutory GST e-invoicing / tax filing automation or full double-entry accounting GL.
- Multi-currency FX conversion inside one organisation (one `currency` per org).
- Live delivery-driver GPS tracking or marketplace storefront.
- Automatic silent conflict resolution or automatic AI mutation of stock/prices.

---

## 5. Core Workflows

1. **Purchase Receipt:** Manager/Clerk selects supplier & store → enters/receives items (partial allowed) → server validates units & computes totals → single DB transaction creates `purchase_receipts` + `purchase_items` + `product_batches` + `inventory_ledger` (`PURCHASE_RECEIPT`) + updates `stock_balances` + inserts `outbox_events`.
2. **Cashier Sale:** Cashier scans barcode or searches → server checks store policy & FEFO/FIFO non-expired batches → atomic DB transaction calculates line tax/totals (never trusting client totals), decrements batches & `stock_balances`, appends `inventory_ledger` (`SALE`), writes `credit_entries` if credit payment, inserts `outbox_events` → returns receipt snapshot.
3. **Credit Repayment:** Accountant/Manager records partial/full cash/mock-digital payment against customer → locks customer credit balance / computes `balance_after` atomically → appends `credit_payments` + `credit_entries` (`REPAYMENT`).
4. **Stock Transfer:** Manager creates transfer `DRAFT → DISPATCHED` (locks & decrements source store, ledger `TRANSFER_OUT`) → destination Manager/Clerk receives `DISPATCHED → RECEIVED` (partial/variance flagged, increments destination store + batch copy, ledger `TRANSFER_IN`).
5. **Stock Adjustment:** Clerk/Manager submits counted delta or physical count with mandatory reason (`DAMAGE | EXPIRY_WRITEOFF | SHRINKAGE | CYCLE_COUNT | OPENING_STOCK | CLEARANCE`) → atomic ledger + balance + batch update.
6. **Offline Sync:** PWA persists durable command (`<deviceId>-<seq10>`) in IndexedDB → online worker flushes in sequence → server returns per-command `APPLIED | DUPLICATE | CONFLICT | REJECTED` → conflicts surface in resolution drawer (adjust qty / mark partial / void / supervisor override); client refreshes delta projection via `GET /sync/changes?cursor=`.

---

## 6. Functional Requirements & MVP Acceptance Criteria

| ID | Area | Requirement | MVP Acceptance Criterion |
|---|---|---|---|
| `FR-AUTH-01` | Auth | Email + password login with Argon2id & rotating HTTP-only refresh cookie | Invalid credentials return `401`; reused revoked refresh token invalidates token family |
| `FR-ORG-01` | Tenancy | Create org, multiple stores, staff memberships with role + store scope | Cross-org and cross-store reads/writes return `403`/`404` with zero data leak |
| `FR-CAT-01` | Catalogue | Org-scoped products (`sku`, `barcode` unique), categories, `base_unit`, unit conversions, suppliers | Duplicate org `sku`/`barcode` returns `409`; unit conversion e.g. `1 kg = 1000 g` converts exactly |
| `FR-PUR-01` | Purchases | POs & partial receiving creating batches + ledger + balance atomically | Receiving 4 of 10 sets PO `PARTIALLY_RECEIVED`, creates batch qty `4`, ledger `+4`, balance `+4` |
| `FR-INV-01` | Inventory | FEFO (expiring) / FIFO (non-expiring) batch selection; exclude expired batches from normal sales | Sale skips expired batch (`expires_at <= store_local_date`) and picks earliest valid expiry |
| `FR-INV-02` | Inventory | Concurrency-safe negative-stock guard (`allow_negative_stock = false` default) | 10 concurrent sales for 1 remaining unit produce exactly 1 success (`201`) and 9 conflicts (`409`) |
| `FR-INV-03` | Inventory | Stock adjustments with reason code & inter-store transfers with state machine | Invalid status jump returns `409`; concurrent transfer vs sale never deadlocks or goes negative |
| `FR-SAL-01` | Sales | Server-calculated integer minor-unit totals & half-up per-line tax; ignore client totals | Tampered client `totalMinor: 1` is ignored; receipt shows server-computed exact total |
| `FR-SAL-02` | Sales | Idempotent `POST /sales` & `POST /purchases` via `Idempotency-Key` | Repeating key with identical body replays original response; different body returns `422` |
| `FR-CRD-01` | Credit | Customer credit limit check, sale debit, partial repayment, append-only credit ledger | Credit sale exceeding `credit_limit` returns `409` (unless Manager override flag); repayment updates `balance_after` accurately |
| `FR-SYN-01` | Offline | IndexedDB command queue, ordered flush, server dedup, explicit conflict payload | Replaying same `commandId` returns `DUPLICATE`; insufficient stock on reconnect returns `CONFLICT` with `expected`/`actual`/`suggestedResolutions` |
| `FR-RPT-01` | Reports | Daily sales, fast/slow movers, low-stock, expiring, supplier history, credit aging, store comparison | Low-stock matches `quantity_on_hand <= reorder_level`; reports reflect committed sales; CSV export works via BullMQ |
| `FR-REC-01` | Audit | Reconciliation check comparing ledger sum vs `stock_balances` vs batch sum | Returns exact drift rows (`0` drift on healthy DB); repair creates explicit audited adjustment/sync event |
| `FR-AI-01` | Optional | OCR invoice parsing (`OCR_ENABLED=false`) + moving-average reorder hint | System runs identically with `OCR_ENABLED=false` and Ollama offline; OCR outputs draft suggestions only |

---

## 7. Non-Functional Requirements

- **Correctness & Durability:** ACID PostgreSQL transactions for all stock/credit writes; `outbox_events` committed in same tx.
- **Security:** Least-privilege RBAC, Argon2id, no passwords/tokens in IndexedDB, PII scrubbing in Pino logs (see [SECURITY-AND-OPERATIONS.md](./SECURITY-AND-OPERATIONS.md)).
- **Accessibility:** WCAG 2.1 AA targets across POS and back-office, keyboard-only POS operation (see [SCREENS-AND-FLOWS.md](./SCREENS-AND-FLOWS.md)).
- **Performance:** Unmeasured portfolio targets (100 stores, 1M ledger rows, p95 search < 300 ms, 500 concurrent sales) tracked in [PERFORMANCE.md](./PERFORMANCE.md).

---

## 8. Assumptions & Open Questions

1. **Assumed:** Single currency per organisation (default `INR`, paise minor units); multi-currency deferred.
2. **Assumed:** Single tax rate per product (`tax_rate_bps`); composite CGST/SGST split can be derived as `50/50` display-only at receipt render time.
3. **Assumed:** `expires_at <= store_local_date` marks a batch expired and unsellable via normal POS (safer for dairy/pharma; confirm if owner wants same-day sellable option later).
4. **Open question (post-MVP):** Should barcode label printing / thermal ESC-POS raw USB printing be added? MVP uses browser print stylesheet (`@media print` 80mm receipt).
5. **Open question (post-MVP):** Offline supervisor PIN unlock for shared tablets (documented caveat in [SECURITY-AND-OPERATIONS.md](./SECURITY-AND-OPERATIONS.md)).
