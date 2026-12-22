# KiranaOS — Architecture & Design Decisions (ADR Log)

> **Status:** Initial pre-implementation decision log (`2026-12-22`). Authority order: user request → [kiranaos-prd-techspec.md](./kiranaos-prd-techspec.md) → [ANTIGRAVITY-INSTRUCTIONS.md](../../ANTIGRAVITY-INSTRUCTIONS.md) → [00-build-playbook.md](../../00-build-playbook.md).

---

### ADR-001 — Integer Minor Units for Money + Server-Authoritative Totals
- **Date:** 2026-12-22
- **Problem:** Source PRD omits SQL types for prices/totals/credit fields. Floating-point money causes rounding drift.
- **Choice:** `BIGINT` integer minor units (`*_minor`, e.g. paise for `INR`) + ISO 4217 `currency CHAR(3)` on `organisations` and transaction headers. JS calculations use `BigInt`. Server always computes totals from DB prices — client totals ignored.
- **Alternatives:** `NUMERIC(18,2)` (heavier JS decimal parsing on every field); IEEE-754 `FLOAT` (unsafe).
- **Consequences:** Zero rounding drift; API DTOs carry `*Minor` integers (safe up to ~₹90 trillion within JS `Number.MAX_SAFE_INTEGER`, stringifiable if exceeded); UI formats currency using `Intl.NumberFormat`.

### ADR-002 — Fixed-Scale `NUMERIC(18,4)` Quantities in Canonical `base_unit`
- **Date:** 2026-12-22
- **Problem:** Shops sell discrete items (`pcs`, `dozen`) and loose goods (`kg`, `g`, `L`, `mL`). PRD leaves `quantity` untyped.
- **Choice:** Store all inventory/ledger/item quantities in PostgreSQL `NUMERIC(18,4)` in product's `base_unit`, serialized as decimal strings in JSON, scaled by `10_000n` in `packages/domain`. `products.allow_fractional = false` enforces whole numbers for `pcs`. Conversions using `unit_conversions.factor_to_base NUMERIC(18,6)` reject non-terminating results beyond 4 dp (`422`).
- **Alternatives:** Integer base micro-units (`BIGINT` forcing every rice/oil SKU to store grams/mL); JS `number` floats (rounding bugs).
- **Consequences:** Human-readable SQL audits (`0.5000 kg`), exact decimal math, no silent truncation; slightly more verbose DTO string parsing.

### ADR-003 — Hybrid Concurrency: Deterministic `FOR UPDATE` Row Locks + `version` Bump
- **Date:** 2026-12-22
- **Problem:** PRD mentions optimistic locking on `stock_balances.version`, while hot-item flash demand (100 simultaneous sales on 1 SKU) causes severe retry storms under pure optimistic concurrency.
- **Choice:** Lock `stock_balances` rows with `SELECT ... FOR UPDATE` in deterministic sorted order (`product_id ASC` single-store; `(store_id ASC, product_id ASC)` cross-store transfers; `customers` locked last). **Also** increment `version = version + 1` on every mutation for stale admin edits and sync conflict diagnostics.
- **Alternatives:** Pure optimistic retry loop (99% rollback waste on hot SKU); `SERIALIZABLE` isolation (high serialization retry rate & unpredictable latency).
- **Consequences:** Eliminates AB-BA deadlocks and retry storms on hot items; short transaction critical section required (`lock_timeout = 3s`).

### ADR-004 — Negative-Stock Policy via Policy Trigger + Transaction Guard
- **Date:** 2026-12-22
- **Problem:** PRD requires no negative stock unless explicitly allowed per store, yet PostgreSQL `CHECK` constraints cannot reference `stores.allow_negative_stock`.
- **Choice:** Default `stores.allow_negative_stock = false`. Enforce in both the locked transaction **and** a `BEFORE INSERT OR UPDATE` trigger on `stock_balances` (raises `23514` if `quantity_on_hand < 0` or `< quantity_reserved` on strict stores). Keep direct `CHECK (quantity >= 0)` on `product_batches` unconditionally. Offline reconnect insufficiency returns `CONFLICT`, never silent negative stock.
- **Alternatives:** Pure `CHECK (quantity_on_hand >= 0)` (simpler, but drops PRD's per-store opt-in override); app-only check (bypassable by bug/script).
- **Consequences:** Unbypassable DB safety for strict stores while retaining owner opt-in backorder deficit mode (`batch_id = NULL` ledger record until next receipt).

### ADR-005 — Append-Only Audit Ledger + Projection (Not Full Event Sourcing)
- **Date:** 2026-12-22
- **Problem:** Avoid conflating an append-only ledger with full event-sourcing complexity.
- **Choice:** `inventory_ledger` is an immutable append-only audit log (`UPDATE`/`DELETE` revoked + trigger-blocked) paired with transactional `stock_balances` projection updated in the same ACID tx. Verified via reconciliation query.
- **Alternatives:** Full event sourcing (replaying streams/snapshots, high complexity, slower reads).
- **Consequences:** Fast O(1) stock reads and simple reporting SQL; requires periodic reconciliation check to prove zero drift.

### ADR-006 — FEFO with Expiry Cutoff, Falling Back to FIFO
- **Date:** 2026-12-22
- **Problem:** PRD lacks exact tie-breaking and same-day expiry rule.
- **Choice:** For `track_expiry = true`: FEFO (`expires_at ASC NULLS LAST, received_at ASC, id ASC`), excluding `expires_at <= store_local_date` from normal sales (requires Manager `CLEARANCE` or `EXPIRY_WRITEOFF`). For `track_expiry = false`: FIFO (`received_at ASC, id ASC`). Multi-batch fulfillment splits across `sale_items` and `inventory_ledger` rows.
- **Alternatives:** Allow selling on expiry date (food-safety risk); LIFO (causes spoilage in retail).
- **Consequences:** Reduces spoilage and protects customers; exact batch provenance on returns/margins.

### ADR-007 — Per-Line Half-Up Tax Rounding in Basis Points
- **Date:** 2026-12-22
- **Problem:** PRD omits rounding mode and tax-inclusive MRP handling.
- **Choice:** Store `tax_rate_bps INTEGER (0..10000)` and org `tax_mode` (`EXCLUSIVE | INCLUSIVE`). Round each line's tax half-up in `BigInt`; for `INCLUSIVE`, `net = gross - tax` so components always sum to `line_total`. Invoice total = `SUM(line_total)`.
- **Alternatives:** Invoice-level rounding (partial line voids drift by 1 paisa); banker's rounding (unexpected for retail receipts).
- **Consequences:** Matches Indian retail GST receipt expectations and stays exact across partial voids.

### ADR-008 — Offline Command ID Format: `<deviceId>-<10-digit seq>` + `device_seq`
- **Date:** 2026-12-22
- **Problem:** PRD example uses `"device-a-0000123"`; offline tablets suffer clock skew.
- **Choice:** `<deviceId>-<10-digit zero-padded seq>` (e.g., `dev_counter1-0000000123`) plus explicit integer `deviceSeq` (`BIGINT`). Enforce both `UNIQUE(organisation_id, command_id)` and `UNIQUE(organisation_id, device_id, device_seq)`.
- **Alternatives:** Bare UUIDv7 (depends on client clock; cannot detect sequence gaps); client timestamp ordering (breaks on clock jump backwards).
- **Consequences:** Immune to clock skew, enables gap detection and causal replay ordering; requires server device registration (`POST /auth/devices`).

### ADR-009 — Mandatory `organisation_id` + Composite FKs (Enhancement over PRD)
- **Date:** 2026-12-22
- **Problem:** PRD schema omits `organisation_id` on several child tables (`stock_balances`, `product_batches`, `sales`, `inventory_ledger`, etc.), risking cross-org bugs.
- **Choice:** Add `organisation_id UUID NOT NULL` to every tenant-owned table and enforce composite FKs `(organisation_id, id)` across org-scoped references. Also add missing PRD tables (`categories`, `unit_conversions`, `product_suppliers`, `stock_transfers`/`_items`, `stock_adjustments`/`_items`, `purchase_orders`/`_items`, `credit_payments`, `refresh_sessions`, `device_registrations`, `outbox_events`, `idempotency_keys`, `notifications`, `uploaded_files`, `daily_sales_rollups`).
- **Alternatives:** Join back to parent `stores` on every query (slower, error-prone).
- **Consequences:** Stronger tenant isolation per `00-build-playbook.md` with negligible column overhead.

### ADR-010 — Shared ₹0 Stack & Single Responsive PWA
- **Date:** 2026-12-22
- **Problem:** Standardize repo stack without over-scoping extra apps.
- **Choice:** TypeScript (strict), Node 22, npm workspaces (`apps/web`, `apps/api`, `apps/worker`, `packages/*`), React 19 + Vite + Tailwind + `idb` + `vite-plugin-pwa`, Fastify 5, Drizzle ORM + PG 16, Redis 7 + BullMQ 5, Zod, `@fastify/swagger`, Pino, MinIO, Mailpit, Vitest + Supertest + Playwright, k6, Docker Compose. Drop separate `apps/mobile-pwa` (one responsive PWA covers desktop POS and tablet/mobile).
- **Alternatives:** Express + Prisma (slower schema startup, heavier runtime); separate mobile repo (duplicated POS code).
- **Consequences:** Zero licensing cost, fast typed API/OpenAPI, single UI codebase to test and maintain.

### ADR-011 — PostgreSQL `pg_trgm` Search (No OpenSearch)
- **Date:** 2026-12-22
- **Problem:** PRD targets p95 product search < 300 ms without paid services or heavy infra.
- **Choice:** B-tree exact barcode index + `pg_trgm` GIN indexes on `products(name, sku)`.
- **Alternatives:** OpenSearch/Meilisearch (extra RAM/container + async sync lag).
- **Consequences:** Zero index drift, minimal Docker footprint; revisit only if measured p95 exceeds 300 ms at scale.

### ADR-012 — Transactional Outbox Polling (`SKIP LOCKED`)
- **Date:** 2026-12-22
- **Problem:** Guarantee events aren't lost after DB commit without Kafka/Debezium.
- **Choice:** Commit `outbox_events` inside business tx; worker polls every 1s with `FOR UPDATE SKIP LOCKED`, enqueues BullMQ job with `jobId = event.id`, marks `PUBLISHED`.
- **Alternatives:** Direct Redis enqueue after commit (loses events on crash); Debezium CDC (heavy ops).
- **Consequences:** At-least-once delivery with idempotent handlers; ~1s max notification latency (acceptable for alerts/reports).

### ADR-013 — Optional OCR / Local AI Behind `OCR_ENABLED=false`
- **Date:** 2026-12-22
- **Problem:** AI/OCR downloads are heavy and must never block core inventory reliability.
- **Choice:** Gate Tesseract.js / Ollama behind `OCR_ENABLED=false` + Docker profile `ai`. Reorder hints use deterministic moving-average formula showing inputs. OCR only populates editable draft purchase fields.
- **Alternatives:** Paid Vision/LLM API (violates ₹0 rule); mandatory local LLM container (breaks low-RAM laptops).
- **Consequences:** Core app runs cleanly on modest hardware; AI stays safely optional and non-authoritative.
