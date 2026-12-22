# KiranaOS — Test Plan

> **Status:** Planned test suite (no tests executed yet — application code not built). Every command below is **planned / not yet executable**. Never report pass/fail results until run against built code.

---

## 1. Strategy & Tooling

| Layer | Tool | Focus |
|---|---|---|
| Unit | Vitest | Pure `packages/domain` & `packages/contracts` math/rules (zero DB) |
| Integration & Concurrency | Vitest + Supertest + Docker PG 16 / Redis 7 | Real transactions, row locks, triggers, RBAC, outbox, sync |
| End-to-End & A11y | Playwright + `@axe-core/playwright` | Critical role journeys, offline mode, keyboard POS, WCAG 2.1 AA |
| Load & Stress | k6 | Search p95, 500 concurrent sales, 100 hot-SKU sales, sync batch |

CI planned order: `lint` → `typecheck` → `test:unit` → `test:integration` → `build` → `test:e2e`.

---

## 2. Unit Tests (`packages/domain`, `packages/contracts`)

| ID | Suite | Scenario & Expected Outcome |
|---|---|---|
| `UT-01` | Money & tax (`EXCLUSIVE`) | `₹10.00` × `1.5`, 5% tax (`500 bps`) → exact paise, half-up at `.5` paisa boundary |
| `UT-02` | Money & tax (`INCLUSIVE`) | MRP `₹100.00` at 18% (`1800 bps`) → `tax = 1525`, `net = 8475`, `net + tax === 10000` |
| `UT-03` | Unit conversion | `500 g → 0.5000 kg`, `250 ml → 0.2500 l`, `1 dozen → 12.0000 pcs` |
| `UT-04` | Unit rejection | `0.5 pcs` when `allow_fractional = false` → throws `INVALID_UNIT_CONVERSION`; `1/3` (>4 dp) rejected |
| `UT-05` | FEFO selection | Picks earliest `expires_at > store_local_date`; skips expired & `expires_at == store_local_date` |
| `UT-06` | FIFO fallback | `track_expiry = false` picks `received_at ASC, id ASC` |
| `UT-07` | Multi-batch split | Request `5` across batches `[2, 10]` → allocations `[{b1, 2}, {b2, 3}]` |
| `UT-08` | State machines | Valid transitions pass; terminal reversals (`RECEIVED → DRAFT`, `VOIDED → COMPLETED`) throw `INVALID_STATE_TRANSITION` |
| `UT-09` | Command ID parser | Accepts `dev_counter1-0000000123`; rejects bad prefix, negative/zero seq, overflow |
| `UT-10` | Reorder moving average | Deterministic 14-day sales avg + safety stock; explains formula inputs, handles zero sales |

---

## 3. Integration Tests (Real PostgreSQL 16 + Redis 7)

| ID | Scenario | Expected Outcome |
|---|---|---|
| `IT-01` | Purchase partial receive | PO `10` → receive `4`: PO `PARTIALLY_RECEIVED`, batch `4.0000`, ledger `+4.0000`, balance `4.0000`; receive `6`: PO `RECEIVED` |
| `IT-02` | Server-authoritative sale | Client sends tampered `totalAmountMinor: 1` / `unitPriceMinor: 1` → ignored or rejected; receipt reflects DB price & tax |
| `IT-03` | `Idempotency-Key` replay | Repeat `POST /sales` with same key + body → `201` + `X-Idempotent-Replay: true`, 1 sale row; same key + changed body → `422 IDEMPOTENCY_KEY_REUSED` |
| `IT-04` | Credit limit & repayment | Sale pushes balance past `credit_limit_minor` → `409 CREDIT_LIMIT_EXCEEDED`; partial repayment updates `balance_after_minor` atomically |
| `IT-05` | Void sale reversal | `POST /sales/:id/void` restores batch + balance via `SALE_VOID` ledger row & `VOID_CREDIT` entry (original row untouched) |
| `IT-06` | Outbox atomicity | Force error after ledger insert inside sale tx → sale, balance, ledger, and `outbox_events` all roll back together |
| `IT-07` | Reconciliation check & repair | Inject direct drift via admin test connection → `GET /inventory/reconciliation` catches exact delta; Owner repair logs `RECONCILIATION_REPAIR` and restores `0` drift |
| `IT-08` | DB immutability & strict trigger | App role `UPDATE`/`DELETE` on `inventory_ledger` or `credit_entries` fails (`42501`); direct `UPDATE stock_balances SET quantity_on_hand = -1` on strict store fails (`23514`) |
| `IT-09` | OCR disabled fallback | With `OCR_ENABLED=false` & Ollama unreachable, invoice upload stores object safely with `ocr_status: "SKIPPED"` and purchase workflow completes |

---

## 4. Concurrency & Race-Condition Matrix (Core Reliability Gate)

| ID | Test | Setup | Expected Outcome |
|---|---|---|---|
| `RC-01` | Two cashiers sell last item | Balance = `1.0000`, fire 2 `POST /sales` (`qty=1`) via `Promise.all` | Exactly **1× `201`**, **1× `409 INSUFFICIENT_STOCK`**, balance = `0.0000`, ledger rows = 1 sale |
| `RC-02` | 100 concurrent hot-SKU sales | Balance = `10.0000`, 100 parallel requests (`qty=1`) | Exactly **10× `201`**, **90× `409`**, balance = `0.0000`, 0 deadlocks, 0 negative stock |
| `RC-03` | Duplicate offline command twice | Send identical `commandId` in parallel & sequentially | 1× `APPLIED`, 1× `DUPLICATE` with identical `saleId`; ledger deducted once |
| `RC-04` | Offline insufficient-stock conflict | Balance drops `5 → 2` online; offline queue syncs `qty=5` + sibling `qty=1` for other product | First returns `CONFLICT` with exact `expected`/`actual`/`suggestedResolutions`; sibling returns `APPLIED`; balance unchanged at `2.0000` |
| `RC-05` | Transfer vs sale race | Store A qty `5`; parallel `TRANSFER_OUT 4` and `SALE 3` | Both serialize cleanly; exactly one wins if `4+3 > 5`, loser gets `409`, sum conserved, zero deadlock |
| `RC-06` | Bidirectional transfer deadlock test | Parallel `A→B` and `B→A` over same 5 products in reversed item order | Sorted `(store_id, product_id)` lock order produces **0 PostgreSQL `40P01` deadlocks** |
| `RC-07` | Adjustment vs sale race | Manager submits `DAMAGE -3` while Cashier sells `4` (stock `5`) | Serialized; loser gets `409 INSUFFICIENT_STOCK`, reconciliation drift = `0` |
| `RC-08` | Concurrent credit sales | Customer remaining credit `10000`; 2 parallel credit sales of `7000` | 1× `201`, 1× `409 CREDIT_LIMIT_EXCEEDED`, `current_balance_minor` matches `SUM(credit_entries)` |

---

## 5. Security, RBAC & Isolation Tests

| ID | Scenario | Expected Outcome |
|---|---|---|
| `SEC-01` | Cross-org access | Org B user requests Org A product/sale/customer/receipt UUID → `404 NOT_FOUND` |
| `SEC-02` | Cross-store access | Store 1 Cashier/Manager requests Store 2 inventory/sales → `403 FORBIDDEN` |
| `SEC-03` | Role matrix enforcement | Cashier blocked from `POST /stock-adjustments`, `OVERRIDE`, `PATCH /stores`; Accountant blocked from `POST /sales`; Platform Admin isolated to `/admin/*` |
| `SEC-04` | Refresh rotation reuse | Replay old refresh cookie after rotation → `401` and **entire `family_id` revoked** |
| `SEC-05` | Upload validation | >10 MB → `413`; renamed `.exe`/`.svg` claiming `image/png` → `415` |
| `SEC-06` | Pino redaction | Log capture during login/credit requests contains `[Redacted]` for passwords, cookies, JWTs, phones, emails |

---

## 6. End-to-End (Playwright) & Accessibility

| ID | Journey | Verification |
|---|---|---|
| `E2E-01` | Full business loop | Owner creates store/product → Manager receives PO partial → Cashier POS keyboard sale (`F2`, barcode burst, `F12`) → split credit sale → Accountant records repayment → Report matches |
| `E2E-02` | Offline sync + conflict UI | Set browser offline → complete sale (`Offline · 1 pending`) → deplete stock via API → restore network → verify Conflict Resolution Drawer → resolve via `Adjust Qty` → verify ledger |
| `E2E-03` | Logout unsynced guard | Queue 1 offline sale → click Sign Out → modal blocks silent discard until acknowledged |
| `A11Y-01` | Axe-core WCAG 2.1 AA | Scan `/login`, `/pos`, `/inventory`, `/sync-conflicts`, `/customers` → 0 critical/serious violations; full keyboard tab order verified manually |

---

## 7. Failure Injection Tests

- Stop Redis mid-run → `POST /sales` still returns `201` (outbox buffered in PG); `/ready` shows `{ postgres: "ok", redis: "degraded" }`; restart Redis → worker drains buffered outbox.
- Stop MinIO → `POST /files/invoices` returns `503`; POS & manual purchase entry unaffected.
- `SIGTERM` worker mid-job → active job completes or safely retries without duplicate notification.

---

## 8. Planned Verification Commands (Not Yet Executable)

```bash
npm run lint
npm run typecheck
npm run test:unit
npm run test:integration          # includes RC-01..RC-08, SEC-01..SEC-06, IT-01..IT-09
npm run test:e2e                  # Playwright + axe-core
k6 run tests/load/smoke.js
k6 run tests/load/product-search.js
k6 run tests/load/concurrent-sales.js
k6 run tests/load/hot-sku.js
```
