# KiranaOS

![Version](https://img.shields.io/badge/version-v1.0.0--rc1-0F172A?style=flat-square)
![Node](https://img.shields.io/badge/node-%3E%3D24.0.0-339933?style=flat-square&logo=node.js&logoColor=white)
![pnpm](https://img.shields.io/badge/pnpm-12.21.0-F69220?style=flat-square&logo=pnpm&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?style=flat-square&logo=typescript&logoColor=white)
![CI Verified](https://img.shields.io/badge/CI-72%2F72%20Vitest%20%7C%205%2F5%20Playwright-10B981?style=flat-square)

Lightweight, reliability-first operating system for small shops (kirana / neighborhood retail). Manages multi-branch catalogues, suppliers, partial purchases, FEFO/FIFO batch and expiry inventory, atomic cashier POS sales, customer credit ledgers, inter-store transfers, offline queueing with explicit conflict review, and store analytics — built on a **₹0 local open-source stack**.

**Core guarantee:** never lose a sale, never silently overwrite a stock conflict, and never allow impossible negative stock under concurrent updates.

---

## Screenshots

### Landing & Counter Preview (Desktop `1440×900`)
![KiranaOS Landing Page](./docs/images/landing.png)

### Cashier POS Terminal (Desktop `1440×900` & Mobile `375×812`)
| Desktop POS (`1440×900`) | Mobile POS (`375×812`) |
|---|---|
| ![KiranaOS POS Desktop](./docs/images/pos-desktop.png) | ![KiranaOS POS Mobile](./docs/images/pos-mobile.png) |

### Inventory & FEFO Batches (`1440×900`)
![KiranaOS Inventory FEFO Batches](./docs/images/inventory-batches.png)

### Suppliers & Purchase Orders (`1440×900`)
![KiranaOS Suppliers & Purchases](./docs/images/suppliers-purchases.png)

### Sales History, Receipts & Partial Returns (`1440×900`)
![KiranaOS Sales History & Returns](./docs/images/sales-history.png)

### Customer Credit Ledger (`1440×900`)
![KiranaOS Customer Credit Ledger](./docs/images/credit-ledger.png)

### Analytics & Financial Reports (`1440×900`)
![KiranaOS Reports & Analytics](./docs/images/reports-analytics.png)

---

## Documentation Index

| Document | Purpose |
|---|---|
| [docs/PRD.md](./docs/PRD.md) | Product contract, 6 roles, scope, non-goals, FR/AC IDs |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | Modular monolith topology, Mermaid diagrams, queues, failure modes |
| [docs/DATA-MODEL.md](./docs/DATA-MODEL.md) | PostgreSQL schema, types, FKs, indexes, constraints, triggers, migrations |
| [docs/API-CONTRACT.md](./docs/API-CONTRACT.md) | `/api/v1` endpoints, RBAC, idempotency, pagination, error envelopes |
| [docs/OFFLINE-SYNC-AND-LEDGER.md](./docs/OFFLINE-SYNC-AND-LEDGER.md) | Append-only ledger semantics, FEFO/FIFO, locks, offline sync & conflict review |
| [docs/SCREENS-AND-FLOWS.md](./docs/SCREENS-AND-FLOWS.md) | Role-scoped screens, POS keyboard/scanner flow, offline UI, WCAG 2.1 AA |
| [docs/SECURITY-AND-OPERATIONS.md](./docs/SECURITY-AND-OPERATIONS.md) | Argon2id, JWT refresh rotation, tenant isolation, IndexedDB security, backups |
| [docs/TEST-PLAN.md](./docs/TEST-PLAN.md) | Unit, integration, concurrency race, RBAC, E2E, and k6 test matrix |
| [docs/IMPLEMENTATION-PLAN.md](./docs/IMPLEMENTATION-PLAN.md) | Delivery milestones, dependencies, exit gates, and risk controls |
| [docs/DECISIONS.md](./docs/DECISIONS.md) | ADRs (integer paise money, decimal qty, locking, rounding, UUIDs) |
| [docs/PERFORMANCE.md](./docs/PERFORMANCE.md) | Scale methodology, k6 harness setup, and hardware considerations |
| [docs/performance/load-test-report.md](./docs/performance/load-test-report.md) | Verified CI benchmarks: Vitest, Playwright, EXPLAIN ANALYZE, and k6 |
| [docs/GAP-AUDIT-AND-REMEDIATION.md](./docs/GAP-AUDIT-AND-REMEDIATION.md) | Functional, UI, API & offline-sync remediation spec |
| [docs/kiranaos-prd-techspec.md](./docs/kiranaos-prd-techspec.md) | Original source PRD & technical specification |

---

## Tech Stack

- **Monorepo:** TypeScript `5.8` (strict), Node.js `>=24.0.0`, pnpm workspaces (`pnpm@12.21.0`)
- **Frontend PWA (`@kiranaos/web`):** React `19`, Vite `6`, Tailwind CSS `4`, IndexedDB (`idb`), TanStack Query `5`, Recharts `2`
- **API (`@kiranaos/api`):** Fastify `5`, Zod `3`, `@fastify/swagger` (OpenAPI 3.1), Pino `9`, Argon2id (`@node-rs/argon2`), HttpOnly JWT refresh rotation
- **Worker (`@kiranaos/worker`):** BullMQ `5`, `ioredis`, Nodemailer (outbox relay, inventory alerts, reports, CSV exports, invoice processing, cleanup)
- **Data & Infra:** PostgreSQL `16` (`pg_trgm`, `citext`), Drizzle ORM `0.45` + Drizzle Kit, Redis `7`, MinIO (Chainguard S3-compatible invoice/export storage), Mailpit
- **Optional OCR/LLM:** Disabled by default (`OCR_ENABLED=false`, Ollama `llama3.2:3b`); core app runs fully without GPU/OCR
- **Testing & Load:** Vitest `3`, Playwright `1.61` + `@axe-core/playwright`, Grafana k6

See [docs/DECISIONS.md](./docs/DECISIONS.md) for architecture trade-offs and ADRs.

---

## Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Node.js | `>= 24.0.0` | Matches `engines.node` in root `package.json` |
| pnpm | `12.21.0` (`>= 10.0.0`) | Workspace package manager (`corepack enable`) |
| Docker + Compose v2 | Latest stable | PostgreSQL 16, Redis 7, MinIO (+ `minio-init`), Mailpit |
| Grafana k6 | `0.50+` or Docker image (optional) | Required only for running `infra/k6/*.js` load scripts |

---

## Repository Layout

```text
kiranaos/
├── apps/
│   ├── api/                  # Fastify 5 modular monolith, Drizzle schema/migrations, seed & explain scripts
│   ├── web/                  # React 19 + Vite + Tailwind PWA (POS, inventory, credit, reports, offline sync)
│   └── worker/               # BullMQ background worker (outbox relay, alerts, exports, cleanup)
├── packages/
│   ├── config/               # Zod-validated environment loader & shared config
│   ├── contracts/            # Shared Zod schemas, API DTOs, error codes, money helpers
│   ├── domain/               # Pure integer-money, tax rounding, unit conversion, FEFO/FIFO helpers
│   └── ui/                   # Shared accessible UI primitives and design tokens
├── design-system/            # Design system specs and CSS/JSON tokens
├── infra/
│   ├── docker-compose.yml    # postgres, redis, minio, minio-init, mailpit
│   ├── k6/                   # Load & contention scripts (smoke.js, sale-contention.js)
│   └── postgres/init.sql     # App role, pg_trgm, citext extensions & grants
├── e2e/                      # Playwright E2E, WCAG 2.1 AA a11y, and responsive visual QA specs
├── docs/                     # Architecture/API specs, screenshots (docs/images/), load report
├── .env.example              # Safe local dev defaults
├── playwright.config.ts      # Playwright configuration
├── pnpm-workspace.yaml       # Workspace definition (apps/*, packages/*)
└── package.json              # Root workspace scripts & devDependencies
```

*(Note: `apps/web` serves both desktop POS and mobile/tablet PWA viewports; see ADR-010 in [docs/DECISIONS.md](./docs/DECISIONS.md).)*

---

## Environment Variables

Copy `.env.example` → `.env` before running locally (never commit `.env`). Full production guidance lives in [docs/SECURITY-AND-OPERATIONS.md](./docs/SECURITY-AND-OPERATIONS.md).

| Variable | Default (dev) | Required in prod | Purpose |
|---|---|---|---|
| `NODE_ENV` | `development` | Yes | Runtime mode (`development` / `production`) |
| `API_PORT` | `3001` | Yes | Fastify API listen port |
| `WEB_ORIGIN` | `http://localhost:5173` | Yes | CORS allowlist & cookie origin |
| `DATABASE_URL` | `postgresql://kirana:kirana_dev@localhost:5432/kiranaos` | Yes (secret) | App PostgreSQL DSN |
| `DATABASE_MIGRATE_URL` | `postgresql://kirana_admin:kirana_admin_dev@localhost:5432/kiranaos` | Yes (secret) | Owner role for schema migrations |
| `REDIS_URL` | `redis://localhost:6379` | Yes (secret) | BullMQ queues & distributed rate limits |
| `JWT_ACCESS_SECRET` | dev placeholder (32+ chars) | Yes (secret) | Signs short-lived access JWT |
| `JWT_REFRESH_PEPPER` | dev placeholder (32+ chars) | Yes (secret) | HMAC pepper for refresh token hashes |
| `MINIO_ENDPOINT` | `http://localhost:9000` | Yes | S3-compatible endpoint for invoices & exports |
| `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` | `minioadmin` / `minioadmin` | Yes (secret) | MinIO credentials |
| `MINIO_BUCKET` | `kiranaos-invoices` | Yes | Private invoice/export bucket |
| `SMTP_HOST` / `SMTP_PORT` | `localhost` / `1025` | Yes | Mailpit local SMTP capture |
| `OCR_ENABLED` | `false` | Optional | Gates optional OCR processing |
| `OLLAMA_URL` | `http://localhost:11434` | Optional | Local Ollama endpoint when OCR/LLM assist enabled |
| `RATE_LIMIT_ENABLED` | `true` | Yes | Enables Fastify rate limiting |

---

## Local Setup & Commands

Run from the repository root:

```bash
# 1. Install dependencies & configure environment
cp .env.example .env
pnpm install --frozen-lockfile

# 2. Start local PostgreSQL 16, Redis 7, MinIO, and Mailpit
pnpm infra:up

# 3. Run migrations & seed dev data (2 demo orgs, 3 stores, 6 role accounts + Corner owner)
pnpm db:migrate
pnpm db:seed

# 4. Start API (:3001), Worker, and Web PWA (:5173) in separate terminals
pnpm dev:api
pnpm dev:worker
pnpm dev:web

# 5. Quality gates, tests, and production build
pnpm lint
pnpm typecheck
pnpm test
pnpm test:e2e
pnpm build

# 6. Optional: scale seed (5,000 SKUs/batches) + query plan analysis & infra teardown
pnpm db:seed:perf && pnpm db:explain
pnpm infra:down
```

Local service URLs:
- **Web PWA:** `http://localhost:5173`
- **API & OpenAPI Swagger UI:** `http://localhost:3001/api/v1` · `http://localhost:3001/docs`
- **Health / Readiness:** `http://localhost:3001/health` · `http://localhost:3001/ready`
- **MinIO Console:** `http://localhost:9001`
- **Mailpit UI:** `http://localhost:8025`

---

## Demo Walkthrough & Operational Flows

1. **Self-Serve Onboarding, Invites & Multi-Tenant Admin:** Register a new shop at `/register` or sign in as **Owner** (`owner@lakshmi.example`), review branches (`Main Bazaar`, `Station Road`) and store settings under **Stores & Staff** (`/stores`), invite staff with copyable `/accept-invite?token=...` links, and manage or revoke memberships. Sign in as **Platform Admin** (`platform@kiranaos.example`) for cross-org provisioning, suspension, and BullMQ DLQ job replay at `/admin/organisations`.
2. **Store Operations Dashboard (`/dashboard`):** **Owner** and **Manager** (`manager@lakshmi.example`) land on `/dashboard` for today's sales, low-stock and expiring (`<= 7d` / expired) batch counts, pending offline queue/conflict status, and cross-store comparison.
3. **Categories, Unit Conversions & Suppliers (`/products`, `/purchases`):** **Owner** and **Manager** create/edit categories, products, pack-to-base unit conversions, and supplier links on `/products`. On `/purchases`, manage suppliers (CRUD + active status), create/edit/submit/cancel purchase orders, receive partial/full or direct deliveries into FEFO batches, and record supplier payments (`OWNER`/`MANAGER`/`ACCOUNTANT`).
4. **Inventory Batches & Multi-Item Transfers (`/inventory`):** Inspect FEFO/FIFO batches (`Fresh Curd Cup 400g`, `Toned Milk Pouch 500ml`), post batch-targeted or physical-count adjustments, and draft, dispatch, partially receive per-line, or cancel multi-item inter-store stock transfers.
5. **Cashier POS, Sales History & Partial Returns (`/pos`, `/sales`):** Sign in as **Cashier** (`cashier@lakshmi.example`) on `/pos` (`F2` search, `F4`/`F8`/`F9` checkout shortcuts, `Ctrl+Enter` complete, inline `+ New Customer`), then inspect `/sales` to filter receipts, reprint 80mm bills, view IndexedDB `Saved Offline Receipts`, process line-level partial returns (`CASH`, `DIGITAL_MOCK`, or `CREDIT_REVERSAL`), or void sales (`OWNER`/`MANAGER`).
6. **Offline Queue & Cashier Conflict Self-Resolution:** Toggle **Offline** in browser DevTools → queue a POS sale (`Offline · 1 queued` in header). Restore network → sync engine replays queued commands with idempotent `commandId` protection; on stock or credit conflicts, cashiers resolve their own conflicts (`ADJUST_QTY` per line, `PARTIAL`, `VOID`, or `Retry`) in the **Conflict Drawer**, while negative-stock/credit overrides stay gated to `OWNER`/`MANAGER` with a required reason.
7. **Credit Ledger & 4-Tab Operational Reports (`/credit`, `/reports`):** Track customer udhaar limits and repayments on `/credit` (default `0` limit for cashiers; limit editing for `OWNER`/`MANAGER`). On `/reports`, inspect **Sales & Movers**, **Inventory Valuation** (`/reports/inventory`), **Supplier Spend** (`/reports/suppliers`), **Credit Aging** (`/reports/credit-aging`), and **Reorder Hints** (`/reports/reorder-hints`), toggle all-store aggregation, and run auto-polled BullMQ CSV exports (`SALES`, `INVENTORY`, `CREDIT_AGING`, `LEDGER`).

### Dev-Only Seed Accounts

> **Dev only.** Never reuse these credentials outside local development. Production startup fails if default/weak secrets are configured.

| Email | Dev Password | Role | Scope |
|---|---|---|---|
| `owner@lakshmi.example` | `KiranaDev123!` | `OWNER` | All stores in Lakshmi Mart (`main-bazaar`, `station-road`) |
| `manager@lakshmi.example` | `KiranaDev123!` | `MANAGER` | Main Bazaar (`main-bazaar`) |
| `cashier@lakshmi.example` | `KiranaDev123!` | `CASHIER` | Main Bazaar (`main-bazaar`) |
| `clerk@lakshmi.example` | `KiranaDev123!` | `INVENTORY_CLERK` | Main Bazaar (`main-bazaar`) |
| `accountant@lakshmi.example` | `KiranaDev123!` | `ACCOUNTANT` | All stores in Lakshmi Mart |
| `platform@kiranaos.example` | `KiranaDev123!` | `PLATFORM_ADMIN` | Cross-org platform admin |
| `owner@corner.example` | `KiranaDev123!` | `OWNER` | Corner Main (`corner-main`, tenant isolation seed) |

---

## Verified CI & Load-Test Benchmarks

All checks below were executed in GitHub Actions (`ubuntu-latest`, run `51318674912`) against live PostgreSQL 16, Redis 7, MinIO, Mailpit, and Grafana k6 containers. Full measurements live in [docs/performance/load-test-report.md](./docs/performance/load-test-report.md).

| Verification | Scope / Configuration | Measured Result |
|---|---|---|
| **Vitest (`pnpm test`)** | `packages/{config,contracts,ui}`, `apps/{api,web,worker}` | **72/72 passed** (incl. 27/27 API tests vs live PG16/Redis7) |
| **Playwright (`pnpm test:e2e`, `E2E_FULL=1`)** | `a11y.spec.ts` (WCAG 2.1 AA axe), `kiranaos-e2e.spec.ts` (online + offline IndexedDB sync), `visual-qa.spec.ts` (1280px & 375px) | **5/5 passed** (`0` console/page/5xx errors, `0` horizontal overflow) |
| **PostgreSQL `EXPLAIN ANALYZE`** | `PERF_SEED_PRODUCTS=5000 pnpm db:seed:perf && pnpm db:explain` | POS catalog: `6.796 ms` · FEFO batch scan: `2.416 ms` · Low-stock scan: `7.670 ms` · 30d summary: `0.096 ms` |
| **k6 Smoke (`infra/k6/smoke.js`)** | 5 VUs, 10s | **685/685 checks (100%)**, `67.2 req/s`, `p95 = 13.74 ms`, `0.00%` failed |
| **k6 Contention (`infra/k6/sale-contention.js`)** | 20 VUs racing on 1 unit (`OPENING_STOCK = 1`) | **100% checks**, `p95 = 185.23 ms`, only `201` / `409` responses, `quantityOnHand == 0` (`0` negative stock / `5xx`) |

*Note: On Windows dev machines where Docker Desktop is offline, unit tests and builds run locally while live PostgreSQL integration tests skip or require starting Docker containers.*

---

## Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| `EADDRINUSE` on `5432` / `6379` / `9000` / `3001` | Existing local service or container bound to port | Stop conflicting service or adjust host ports in `.env` and `infra/docker-compose.yml` |
| `extension "pg_trgm" does not exist` | Migrations run without owner privileges | Run `pnpm db:migrate` using `DATABASE_MIGRATE_URL` (`kirana_admin`) |
| API returns `503` on `/ready` | PostgreSQL or Redis still starting | Wait for `docker compose -f infra/docker-compose.yml ps` to report `healthy` |
| `401` immediately after login in browser | Origin mismatch between `WEB_ORIGIN` and browser URL | Ensure `WEB_ORIGIN` matches browser origin (`http://localhost:5173` vs `127.0.0.1`) |
| Invoice upload or export fails with missing bucket | `minio-init` container did not complete | Run `docker compose -f infra/docker-compose.yml up -d minio-init` to create `kiranaos-invoices` |
| Stale offline queue after DB reset | Browser IndexedDB retains previous device queue | Clear site data in browser DevTools Application tab before re-testing |
| OCR job skipped | `OCR_ENABLED=false` (default) or Ollama not running | Expected behavior; enter purchases manually or enable `OCR_ENABLED=true` with Ollama |
