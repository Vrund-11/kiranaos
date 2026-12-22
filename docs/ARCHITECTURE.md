# KiranaOS — Architecture

> **Status:** Target architecture (code not yet implemented). Grounded in [PRD.md](./PRD.md), [kiranaos-prd-techspec.md](./kiranaos-prd-techspec.md), and [00-build-playbook.md](../../00-build-playbook.md).

---

## 1. Architectural Style

**Modular monolith + dedicated worker + offline-capable PWA.** One Fastify API process hosts well-separated domain modules sharing pure business rules (`packages/domain`) and Zod DTO contracts (`packages/contracts`). One BullMQ worker process handles asynchronous outbox relay, alerts, reports, exports, cleanup, and optional OCR. Extract services only if runtime isolation or independent scaling later proves necessary (e.g., GPU/CPU-heavy OCR).

---

## 2. Component Diagram

```mermaid
flowchart LR
  subgraph Client["Client (Browser / Tablet PWA)"]
    UI["React 19 + Tailwind UI"]
    SW["Service Worker (Workbox)"]
    IDB["IndexedDB (Command Queue + Catalog Snapshot)"]
    UI --> IDB
    UI --> SW
  end

  subgraph Core["KiranaOS Application (Node 22)"]
    API["Fastify 5 API (/api/v1)"]
    Worker["BullMQ Worker Process"]
    Domain["packages/domain (Money, Tax, Units, FEFO/FIFO)"]
    API --> Domain
    Worker --> Domain
  end

  subgraph Infra["Local Docker Infrastructure"]
    PG["PostgreSQL 16 (pg_trgm)"]
    Redis["Redis 7 (BullMQ + Rate Limits + Cache)"]
    MinIO["MinIO (Invoice Objects)"]
    Mailpit["Mailpit (Local SMTP)"]
    OCR["Ollama / Tesseract (Optional, Flagged Off)"]
  end

  UI -- "HTTPS JSON + HTTP-only Cookie" --> API
  API --> PG
  API --> Redis
  API --> MinIO
  Worker --> PG
  Worker --> Redis
  Worker --> MinIO
  Worker --> Mailpit
  Worker -. "OCR_ENABLED=true" .-> OCR
```

---

## 3. Monorepo & Module Boundaries

| Workspace | Responsibility | Forbidden Dependencies |
|---|---|---|
| `packages/contracts` | Zod request/response schemas, error codes, RBAC enum, sync command schemas | No DB, HTTP, DOM, or Node fs imports |
| `packages/domain` | Pure integer-money math, half-up tax rounding, unit conversions, FEFO/FIFO batch allocator, state machine transition guards | No I/O, no Drizzle, no Fastify |
| `packages/config` | Env parsing/validation, shared `tsconfig`, lint rules | No business logic |
| `packages/ui` | Accessible primitives (Button, Drawer, Table, Toast, Badge, ScannerInput) | No API fetching |
| `apps/api` | Fastify server, auth/tenant plugins, `@fastify/swagger`, Drizzle DB layer, HTTP modules | Must not execute long OCR/CSV jobs inline |
| `apps/worker` | Outbox poller + BullMQ processors (retries, backoff, DLQ) | Must not accept public HTTP traffic |
| `apps/web` | Vite React PWA, routes per role, POS keyboard/barcode view, IndexedDB sync engine | Never computes authoritative totals/tax |

### Backend Modules (`apps/api/src/modules/`)

`auth`, `organisations`, `stores`, `users`, `categories`, `products`, `suppliers`, `purchases`, `inventory` (balances, batches, ledger, adjustments, transfers, reconciliation), `sales`, `customers` (credit ledger + payments), `sync`, `reports`, `notifications`, `files`, `health`, `audit`.

Each module contains `routes.ts`, `service.ts`, `repository.ts`, `schema.ts` (referencing `packages/contracts`). Cross-module mutations call the owning module's `service.ts` inside the caller's DB transaction handle (`tx`).

---

## 4. Deployment Topology

### Local Development (Docker Compose — ₹0)

| Service | Container / Process | Local Port | Role |
|---|---|---|---|
| `postgres` | `postgres:16-alpine` | `5432` | Primary ACID store + `pg_trgm` |
| `redis` | `redis:7-alpine` | `6379` | BullMQ queues, rate limits, short-TTL search/report cache |
| `minio` | `minio/minio` | `9000` / `9001` | Private S3 bucket (`kirana-invoices`) + console |
| `mailpit` | `axllent/mailpit` | `1025` / `8025` | SMTP sink + web inbox |
| `ollama` (profile `ai`) | `ollama/ollama` | `11434` | Optional local model (off by default) |
| `api` | Node 22 (`apps/api`) | `3001` | Modular monolith API + Swagger UI |
| `worker` | Node 22 (`apps/worker`) | none (internal metrics optional) | Background jobs + outbox relay |
| `web` | Vite dev / static Nginx | `5173` | React PWA |

### Future Hosting Topology (Not Provisioned)

Single VPS or free-tier managed containers (1 API container, 1 worker container, managed/containerized Postgres with daily `pg_dump`, Redis, S3-compatible object store, HTTPS reverse proxy). No hosting currently exists.

---

## 5. Atomic Write & Event Flow (Sale Example)

```mermaid
sequenceDiagram
  autonumber
  participant POS as "Cashier PWA"
  participant API as "Fastify API"
  participant PG as "PostgreSQL 16"
  participant W as "Outbox Relay + Worker"
  participant R as "Redis / BullMQ"

  POS->>API: "POST /api/v1/sales (Idempotency-Key)"
  API->>PG: "BEGIN tx"
  API->>PG: "Check idempotency_keys (insert/lock)"
  API->>PG: "SELECT stock_balances FOR UPDATE (ORDER BY product_id ASC)"
  API->>PG: "SELECT product_batches FOR UPDATE (FEFO/FIFO, non-expired)"
  API->>API: "Compute minor-unit totals & half-up tax (packages/domain)"
  API->>PG: "Insert sales, sale_items, inventory_ledger, outbox_events"
  API->>PG: "Update stock_balances (qty, version+1) & product_batches"
  API->>PG: "If credit: lock customer, check limit, insert credit_entries"
  API->>PG: "Store response in idempotency_keys"
  API->>PG: "COMMIT tx"
  API-->>POS: "201 Created (receipt snapshot)"
  loop Every 500ms-1s
    W->>PG: "Claim PENDING outbox_events (FOR UPDATE SKIP LOCKED)"
    W->>R: "Enqueue BullMQ jobs (jobId = event.id)"
    W->>PG: "Mark outbox_events PUBLISHED"
  end
  R->>W: "Process inventory-alerts / reports"
```

**Delivery guarantee:** at-least-once from outbox → BullMQ (`jobId = outbox_event.id` deduplicates active/recent jobs). Every worker handler must be idempotent. Details on offline sync and stock invariants live in [OFFLINE-SYNC-AND-LEDGER.md](./OFFLINE-SYNC-AND-LEDGER.md).

---

## 6. Background Queues (BullMQ)

| Queue | Trigger | Concurrency | Retries / Backoff | Idempotency Key |
|---|---|---|---|---|
| `outbox-relay` (in-process loop) | Poll `outbox_events` (`PENDING`) | 1 batch (50 rows) | Next tick + exponential error sleep | `event.id` as BullMQ `jobId` |
| `inventory-alerts` | `sale.committed`, `stock.adjusted`, hourly expiry cron | 4 | 5 attempts, exp 2s→32s | `(org, store, product/batch, alertType, localDate)` |
| `invoice-processing` | `invoice.uploaded` (`OCR_ENABLED=true` only) | 1 | 3 attempts, exp 5s→20s | `uploaded_file.id` |
| `reports` | Nightly cron per store tz + manual trigger | 2 | 3 attempts, exp 10s→60s | `(org, store, reportDate)` |
| `sync` | Optional deferred bulk sync batches (`>20` cmds) | 2 | 5 attempts, exp 2s→30s | `(org, command_id)` |
| `exports` | `POST /reports/exports` CSV request | 2 | 3 attempts, exp 5s→20s | `export_job.id` |
| `cleanup` | Daily cron (expired temp OCR images, old idempotency keys, revoked sessions) | 1 | 3 attempts, exp 30s | Date-scoped batch delete |

Failed jobs exceeding max retries land in BullMQ failed set + mirror alert row in `notifications` (DLQ view for `PLATFORM_ADMIN` / `OWNER`).

---

## 7. Failure Modes & Degradation

| Dependency / Failure | Impact | Mitigation / Recovery |
|---|---|---|
| PostgreSQL down | Writes/reads unavailable | `/ready` returns `503`; API rejects mutations cleanly; POS queues sales offline in IndexedDB |
| Redis down | Rate-limit fallback, cache bypass, background queues paused | Outbox rows remain safely in Postgres (`PENDING`); API continues transactional sales using in-memory fallback limiter per IP; `/ready` reports degraded Redis |
| BullMQ worker crash | Delayed alerts/exports/reports | Unfinished jobs stall-recover via BullMQ; outbox poller resumes unpublished rows on restart |
| MinIO down | Invoice upload / CSV download fails (`503`) | Core POS, purchases (manual entry), and credit unaffected; UI shows retry banner |
| Mailpit down | Email notifications fail in worker | Retries with backoff; in-app `notifications` table still records alerts |
| Ollama / Tesseract unavailable or disabled | OCR / NL summaries skipped | `OCR_ENABLED=false` default; deterministic moving-average reorder hints and manual purchase form always work |
| Client network drop mid-request | Unknown whether server committed | Client retries with same `Idempotency-Key` / `commandId`; server replays original receipt without double deduction |
| Tablet wall-clock skew | Bad client timestamp | Server uses authoritative DB `now()` and store timezone; offline ordering uses monotonic `device_seq`, not client clock |

---

## 8. Key Architecture Trade-offs

| Decision | Chosen | Alternative | Why |
|---|---|---|---|
| Topology | Modular monolith + 1 worker | Microservices | Shared ACID transactions across sales/stock/credit/outbox without distributed sagas; low ops cost |
| Stock concurrency | `FOR UPDATE` ordered by `(store_id, product_id)` + `version` bump | Pure optimistic retry loop | Hot-item bursts (100 concurrent sales) serialize cleanly without retry storms/livelock; `version` kept for stale admin edits & sync diagnostics |
| Ledger model | Append-only audit ledger + transactional projection | Full event sourcing | Sub-millisecond balance reads, simple SQL joins, zero event-schema replay burden; drift caught by reconciliation job |
| Product search | PostgreSQL `pg_trgm` GIN + prefix/barcode B-tree | OpenSearch / Meilisearch | Keeps infra to Postgres + Redis (₹0, zero sync lag); targets p95 < 300 ms at portfolio scale |
| Event relay | Postgres `outbox_events` polling (`SKIP LOCKED`) | Debezium CDC / Kafka | Zero extra cluster; handles 100s–1,000s events/s effortlessly on single PG node |
| Offline sync | Ordered client command log (`POST /sync/commands`) | CRDT / LWW state sync | Financial/inventory mutations cannot merge via Last-Write-Wins; commands preserve business intent and explicit conflicts |
