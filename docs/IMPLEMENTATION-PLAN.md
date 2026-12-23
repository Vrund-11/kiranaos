# KiranaOS — Implementation Plan

> **Status:** Implemented & CI-verified (`M1–M6` complete in CI run `51318674912`). Core API (27 tests), Worker (26 tests), Web (8 tests), Packages (11 tests), Playwright visual/a11y/offline-E2E (5 tests), `5k` synthetic EXPLAIN ANALYZE, and k6 smoke + hot-SKU contention passed in GitHub Actions Ubuntu CI. Local Windows Docker daemon was offline during M6 verification, so live PG/Redis/MinIO/k6 checks rely on CI rather than local Docker.

| Milestone | Scope | Status |
|---|---|---|
| M1 | Foundation, auth, org/store setup, catalogue, staff RBAC | `[x]` Done (CI verified) |
| M2 | Purchases, batches, append-only ledger, stock balances | `[x]` Done (CI verified) |
| M3 | Cashier POS sales, customer credit, concurrency-safe deduction | `[x]` Done (CI verified) |
| M4 | Offline IndexedDB command queue, sync endpoint, conflict UI | `[x]` Done (CI verified) |
| M5 | Alerts, reports, exports, optional invoice OCR & reorder hints | `[x]` Done (CI verified) |
| M6 | Scale seed (`5k`), k6 smoke & contention, EXPLAIN ANALYZE, QA | `[x]` Done (5k CI verified; 1M local soak deferred) |

---

## Milestone 1 — Foundation, Auth, Org/Store, Catalogue & RBAC

**Dependencies:** None.
- [ ] Scaffold npm workspaces monorepo (`apps/web`, `apps/api`, `apps/worker`, `packages/contracts`, `packages/domain`, `packages/config`, `packages/ui`).
- [ ] Add `infra/docker-compose.yml` (`postgres:16-alpine`, `redis:7-alpine`, `minio`, `mailpit`, optional `ollama` profile) + `.env.example`.
- [ ] Implement Zod env validation rejecting default/weak secrets when `NODE_ENV=production`.
- [ ] Configure Drizzle ORM + Drizzle Kit, dual roles (`kirana_admin` / `kirana_app`), enable `pg_trgm` + `citext`.
- [ ] Implement migrations for `organisations`, `stores`, `users`, `memberships`, `refresh_sessions`, `device_registrations`, `categories`, `products`, `unit_conversions`, `suppliers`, `product_suppliers`, `idempotency_keys`, `outbox_events`, `notifications`.
- [ ] Implement Pino logger with PII redaction, `X-Request-Id`, error envelope, `@fastify/helmet`, `@fastify/cors`, `@fastify/rate-limit`, `@fastify/swagger` (`/docs`).
- [ ] Implement `GET /health`, `GET /ready`, Argon2id auth + rotating HTTP-only refresh cookie + reuse detection, store-scoped RBAC plugin.
- [ ] Implement org, store, staff invite, category, supplier, product, and unit conversion APIs + minimal React UI shell (`/login`, `/stores`, `/staff`, `/products`).
- [ ] Write dev-only seed (`2` stores, `6` role accounts, sample SKUs).
- [ ] Pass unit tests (unit conversion, validation) + integration tests (`SEC-01..SEC-04`).

**Acceptance criteria:** Fresh developer runs Docker + migrate + seed + dev; all 6 roles authenticate with proper scope; cross-org returns `404`, cross-store returns `403`; OpenAPI loads at `/docs`.
**Risks:** Cookie SameSite/origin mismatch on localhost; dual Postgres role setup friction.
**Exit gate:** Record commands run, pass counts, OpenAPI check, known issues, update doc status.

---

## Milestone 2 — Purchases, Batches, Ledger & Stock Balances

**Dependencies:** M1 complete.
- [ ] Add migrations for `product_batches`, `stock_balances`, `inventory_ledger`, `stock_adjustments`, `stock_adjustment_items`, `stock_transfers`, `stock_transfer_items`, `purchase_orders`, `purchase_order_items`, `purchase_receipts`, `purchase_items`, `uploaded_files` + immutability & negative-stock policy triggers.
- [ ] Implement `packages/domain` pure integer-money, half-up tax, FEFO/FIFO allocator, and state-machine guards (`UT-01..UT-08`).
- [ ] Implement `Idempotency-Key` middleware/table guard.
- [ ] Implement PO creation, partial receiving (`POST /purchases/:id/receive`), batch creation, ledger append, balance `FOR UPDATE` update, and outbox insert in one tx.
- [ ] Implement stock adjustments (`reasonCode`) and inter-store transfers (`DRAFT → DISPATCHED → RECEIVED`) with `(store_id, product_id)` sorted locking.
- [ ] Implement inventory read endpoints (`GET /inventory/:productId`, `/low-stock`, `/expiring`, `/ledger`).
- [ ] Build `/purchases`, `/inventory`, `/adjustments`, `/transfers` UI screens with loading/empty/error states.
- [ ] Pass `IT-01`, `IT-06`, `IT-08`, `RC-05`, `RC-06`, `RC-07`.

**Acceptance criteria:** Partial receiving updates PO/batches/ledger/balance atomically; triggers block ledger tampering and negative stock on strict stores; zero deadlocks in transfer race tests.
**Risks:** Trigger performance on bulk inserts (benchmark during M6); unit-conversion rounding edge cases.
**Exit gate:** Record test output + SQL reconciliation check returning `0` drift.

---

## Milestone 3 — Cashier POS Sales, Customer Credit & Concurrency

**Dependencies:** M2 complete.
- [ ] Add migrations for `customers`, `sales`, `sale_items`, `credit_entries`, `credit_payments` + `credit_entries` immutability trigger.
- [ ] Implement atomic `POST /sales` (server-calculated totals, FEFO/FIFO multi-batch split, expired-batch exclusion, negative-stock guard, customer lock + credit limit check, `outbox_events`).
- [ ] Implement `POST /sales/:saleId/void`, customer CRUD, `GET /customers/:id/ledger`, `POST /customers/:id/payments`.
- [ ] Build keyboard/barcode-scanner-fast `/pos` screen (HID burst detection, `F2/F4/F8/F9/F12`, 80mm `@media print` receipt), `/sales`, and `/customers`.
- [ ] Pass `IT-02..IT-05`, `RC-01`, `RC-02`, `RC-08`.

**Acceptance criteria:** Tampered client totals ignored; 100 concurrent hot-SKU sales produce zero negative stock & zero deadlocks; credit ledger balance matches `SUM(credit_entries)`.
**Risks:** Barcode scanner focus hijacking inside modals; multi-batch receipt display clarity.
**Exit gate:** Record concurrency test pass counts + manual POS keyboard smoke check.

---

## Milestone 4 — Offline Command Queue, Sync & Conflict UI

**Dependencies:** M3 complete.
- [ ] Add migration for `sync_commands` with `UNIQUE(organisation_id, command_id)` and `UNIQUE(organisation_id, device_id, device_seq)`.
- [ ] Implement `POST /sync/commands` (per-command tx/savepoint, `APPLIED | DUPLICATE | CONFLICT | REJECTED`, exact conflict JSON), `GET /sync/changes?cursor=`, `GET /sync/conflicts`, `POST /sync/conflicts/:commandId/resolve`.
- [ ] Configure `vite-plugin-pwa` (Workbox app-shell caching ONLY — never cache `/api/v1/*`) + `idb` schema (`kiranaos_offline_v1`, zero secrets/tokens).
- [ ] Implement offline sync engine in `apps/web` (monotonic `deviceSeq`, ordered flush, backoff, delta pull with tombstones, logout unsynced guard).
- [ ] Build header sync badge, Pending Queue drawer, and Conflict Resolution drawer (`ADJUST_QTY | PARTIAL | VOID | OVERRIDE`).
- [ ] Pass `RC-03`, `RC-04`, `E2E-02`, `E2E-03`.

**Acceptance criteria:** Offline sale queues, survives tab refresh, syncs cleanly on reconnect; duplicate replays return `DUPLICATE`; depleted stock surfaces `CONFLICT` drawer with explicit actions (never silent negative stock).
**Risks:** IndexedDB quota/eviction on mobile browsers (warn user); double-submit race on reconnect listener.
**Exit gate:** Record Playwright offline + conflict test evidence.

---

## Milestone 5 — Alerts, Reports, Exports & Optional OCR/AI

**Dependencies:** M4 complete.
- [ ] Implement `apps/worker` outbox relay (`SKIP LOCKED`), BullMQ queues (`inventory-alerts`, `reports`, `exports`, `invoice-processing`, `cleanup`, `sync`), retry/backoff, DLQ notification + `/admin/dlq`.
- [ ] Add `daily_sales_rollups` migration + nightly per-store-timezone rollup job.
- [ ] Implement reports (`/reports/sales`, `/inventory`, `/movers`, `/suppliers`, `/credit-aging`, `/store-comparison`, `/reorder-hints` moving average) + async CSV export to MinIO.
- [ ] Implement `POST /files/invoices` (10 MB, magic-byte sniff, private MinIO) + optional OCR behind `OCR_ENABLED=false` (`IT-09`).
- [ ] Build `/dashboard`, `/reports`, notification bell, `/admin/organisations`, and `/admin/dlq`.
- [ ] Pass `IT-09`, `SEC-05`, `SEC-06`, failure-injection tests (Redis/MinIO down, worker SIGTERM), `E2E-01`, `A11Y-01`.

**Acceptance criteria:** Core workflows run unchanged with `OCR_ENABLED=false` and Ollama offline; CSV export completes asynchronously; DLQ retry works idempotently; 0 critical/serious axe violations.
**Risks:** Slow Tesseract memory spikes on large scans (run concurrency `1`, cap image size); report query plans on 1M rows.
**Exit gate:** Record E2E, failure-injection, and axe audit outputs.

---

## Milestone 6 — Scale Testing, Reconciliation & Demo Finish

**Dependencies:** M5 complete.
- [ ] Implement `GET /inventory/reconciliation`, `POST /inventory/reconciliation/repair`, and `/reconciliation` UI (`IT-07`).
- [ ] Write `npm run db:seed:scale` (100 stores, 1M `inventory_ledger` rows) + k6 scripts in `tests/load/`.
- [ ] Run benchmarks on documented hardware; save **real measured** output to `docs/performance/load-test-report.md` and update [PERFORMANCE.md](./PERFORMANCE.md).
- [ ] Run `EXPLAIN (ANALYZE, BUFFERS)` on top 5 hot queries; tune indexes only where measured slow.
- [ ] Execute full PRD §15 demo script end-to-end; record walkthrough; update `README.md` status from planned → actual implemented vs deferred.

**Acceptance criteria:** `0` drift on reconciliation after load tests; honest measured load-test report committed; fresh clone runs end-to-end from README.
**Risks:** Local laptop CPU/RAM ceiling preventing full 500-VU saturation (document exact hardware limit honestly).
**Exit gate:** Final handoff per `ANTIGRAVITY-INSTRUCTIONS.md`.
