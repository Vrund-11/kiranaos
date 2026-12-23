# KiranaOS

> **Status:** Implemented across `apps/{api,web,worker}` and `packages/{config,contracts,domain,ui}` (`v1.0.0-rc1`). CI verified (`72/72` Vitest tests, `5/5` Playwright visual/WCAG/offline-sync E2E, `EXPLAIN ANALYZE` over 5k seeded SKUs, and k6 smoke + 20-VU contention in GitHub Actions run `51318674912`). Local Windows verification covered unit tests + production builds (`16` PG integration tests skipped locally due to offline Windows Docker).

Lightweight, reliability-first operating system for small shops (kirana / neighborhood retail). Manages multi-branch catalogues, suppliers, partial purchases, batch/expiry inventory, atomic cashier POS sales, customer credit ledgers, inter-store transfers, temporary offline queueing with explicit conflict review, and local reports — built on a **₹0 local open-source stack**.

**Core guarantee:** never lose a sale, never silently overwrite a stock conflict, and never leave impossible negative stock under concurrent updates.

---

## Documentation Index

| Document | Purpose |
|---|---|
| [docs/PRD.md](./docs/PRD.md) | Condensed product contract, 6 roles, scope, non-goals, FR/AC IDs |
| [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md) | Modular monolith topology, Mermaid diagrams, queues, failure modes |
| [docs/DATA-MODEL.md](./docs/DATA-MODEL.md) | PostgreSQL schema, types, FKs, indexes, constraints, triggers, migrations |
| [docs/API-CONTRACT.md](./docs/API-CONTRACT.md) | `/api/v1` endpoints, RBAC, idempotency, pagination, errors, JSON examples |
| [docs/OFFLINE-SYNC-AND-LEDGER.md](./docs/OFFLINE-SYNC-AND-LEDGER.md) | Ledger semantics, FEFO/FIFO, locks, negative stock, offline sync & conflicts |
| [docs/SCREENS-AND-FLOWS.md](./docs/SCREENS-AND-FLOWS.md) | Screens for all 6 roles, POS keyboard/scanner flow, offline UI, WCAG 2.1 AA |
| [docs/SECURITY-AND-OPERATIONS.md](./docs/SECURITY-AND-OPERATIONS.md) | Argon2id, JWT refresh rotation, tenant isolation, IndexedDB risk, `.env.example`, backup/restore |
| [docs/TEST-PLAN.md](./docs/TEST-PLAN.md) | Unit, integration, concurrency race, RBAC, E2E, k6 test matrix & planned commands |
| [docs/IMPLEMENTATION-PLAN.md](./docs/IMPLEMENTATION-PLAN.md) | Milestones 1–6 checklist (`[ ]`), dependencies, exit gates, risks |
| [docs/DECISIONS.md](./docs/DECISIONS.md) | ADRs resolving PRD gaps/conflicts (money, units, locks, rounding, IDs) |
| [docs/PERFORMANCE.md](./docs/PERFORMANCE.md) | Unmeasured targets, reproducible k6 setup, hardware & report template |
| [docs/kiranaos-prd-techspec.md](./docs/kiranaos-prd-techspec.md) | Original source PRD & technical specification |
| [../00-build-playbook.md](../00-build-playbook.md) | Shared ₹0 build playbook (workspace root) |
| [../ANTIGRAVITY-INSTRUCTIONS.md](../ANTIGRAVITY-INSTRUCTIONS.md) | Shared execution and documentation contract (workspace root) |

---

## Tech Stack (Planned)

- **Monorepo:** TypeScript (strict), Node.js 22 LTS, npm workspaces
- **Frontend PWA:** React 19, Vite, Tailwind CSS, IndexedDB (`idb`), `vite-plugin-pwa` (Workbox), TanStack Query
- **API:** Fastify 5, Zod, `@fastify/swagger`, Pino, Argon2id (`@node-rs/argon2`), HTTP-only JWT refresh rotation
- **Data & Jobs:** PostgreSQL 16 (`pg_trgm`), Drizzle ORM + Drizzle Kit, Redis 7, BullMQ 5
- **Local Infra (₹0):** Docker Compose, MinIO (invoice files), Mailpit (email), optional Tesseract.js / Ollama behind `OCR_ENABLED=false`
- **Testing & Load:** Vitest, Supertest, Playwright, k6

See [docs/DECISIONS.md](./docs/DECISIONS.md) for trade-offs and alternatives.

---

## Prerequisites

| Tool | Version | Notes |
|---|---|---|
| Node.js | 22 LTS | Matches planned runtime & ESM support |
| npm | 10+ | Workspaces & lockfile pinning |
| Docker + Compose v2 | Latest stable | PostgreSQL 16, Redis 7, MinIO, Mailpit |
| k6 | 0.50+ (optional) | Needed only for Milestone 6 load tests |
| Ollama / Tesseract | Optional | Disabled by default (`OCR_ENABLED=false`); see GPU/RAM notes in [docs/PERFORMANCE.md](./docs/PERFORMANCE.md) |

---

## Target Folder Layout

```text
kiranaos/
├── apps/
│   ├── web/                  # React + Vite + Tailwind PWA (POS, Manager, Admin, Offline worker)
│   ├── api/                  # Fastify 5 modular monolith + Drizzle schema/migrations + OpenAPI
│   └── worker/               # BullMQ worker (outbox relay, alerts, reports, OCR, exports, cleanup)
├── packages/
│   ├── contracts/            # Shared Zod schemas, API DTOs, error codes, sync command types
│   ├── domain/               # Pure integer-money, tax rounding, unit conversion, FEFO/FIFO helpers
│   ├── config/               # Shared env validation (Zod), tsconfig bases, eslint config
│   └── ui/                   # Reusable accessible Tailwind components
├── infra/
│   └── docker-compose.yml    # postgres, redis, minio, mailpit (optional ollama profile)
├── tests/
│   ├── e2e/                  # Playwright suites
│   └── load/                 # k6 scripts (smoke, search, concurrent sales)
├── docs/                     # All specs + docs/performance/load-test-report.md (future)
├── .env.example              # Safe dev defaults only (no real secrets)
└── package.json              # npm workspaces root
```

*(Note: `apps/web` serves both desktop POS and mobile/tablet PWA; no separate `apps/mobile-pwa` app — see ADR-010 in [docs/DECISIONS.md](./docs/DECISIONS.md).)*

---

## Planned Environment Variables

Copy `.env.example` → `.env` (never commit `.env`). Full annotated `.env.example` template lives in [docs/SECURITY-AND-OPERATIONS.md](./docs/SECURITY-AND-OPERATIONS.md).

| Variable | Default (dev) | Required in prod | Purpose |
|---|---|---|---|
| `NODE_ENV` | `development` | Yes | Runtime mode |
| `API_PORT` | `3001` | Yes | Fastify listen port |
| `WEB_ORIGIN` | `http://localhost:5173` | Yes | CORS allowlist + cookie origin |
| `DATABASE_URL` | `postgresql://kirana:kirana_dev@localhost:5432/kiranaos` | Yes (secret) | App PostgreSQL DSN |
| `DATABASE_MIGRATE_URL` | `postgresql://kirana_admin:kirana_admin_dev@localhost:5432/kiranaos` | Yes (secret) | Owner role for migrations |
| `REDIS_URL` | `redis://localhost:6379` | Yes (secret) | BullMQ + rate limits + cache |
| `JWT_ACCESS_SECRET` | dev placeholder (32+ chars) | Yes (secret) | Signs short-lived access JWT |
| `JWT_REFRESH_PEPPER` | dev placeholder (32+ chars) | Yes (secret) | HMAC pepper for refresh hashes |
| `MINIO_ENDPOINT` | `http://localhost:9000` | Yes | Local S3-compatible endpoint |
| `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` | `minioadmin` / `minioadmin` | Yes (secret) | Invoice upload storage |
| `MINIO_BUCKET` | `kiranaos-invoices` | Yes | Private invoice bucket |
| `SMTP_HOST` / `SMTP_PORT` | `localhost` / `1025` | Yes | Mailpit local capture |
| `OCR_ENABLED` | `false` | Optional | Gate Tesseract/Ollama OCR jobs |
| `OLLAMA_URL` | `http://localhost:11434` | Optional | Local LLM summary / OCR assist |

---

## Planned Commands (Not Yet Executable)

Run from `kiranaos/` once Milestone 1 scaffolds `package.json`:

```bash
# 1. Setup
cp .env.example .env
npm ci
docker compose -f infra/docker-compose.yml up -d

# 2. Database migrate & dev-only seed
npm run db:migrate
npm run db:seed          # creates 2 demo stores + 6 role accounts (dev only)
npm run db:seed:scale    # optional: 100 stores + 1M ledger rows for Milestone 6

# 3. Start apps (separate terminals or root dev script)
npm run dev              # starts api (:3001), worker, web (:5173)

# 4. Checks & tests
npm run lint
npm run typecheck
npm run test:unit        # packages/domain + contracts
npm run test:integration # Fastify + Testcontainers/Docker Postgres + Redis (incl. race tests)
npm run test:e2e         # Playwright
pnpm run build

# 5. Load & E2E verification (CI scripts)
pnpm test:e2e
pnpm db:seed:perf && pnpm db:explain
```

*(Note: Package manager is `pnpm` via root [package.json](./package.json); legacy npm examples in older specs map directly to `pnpm` scripts.)*

Planned local URLs:
- Web PWA: `http://localhost:5173`
- API + OpenAPI docs: `http://localhost:3001/api/v1` · `http://localhost:3001/docs`
- MinIO Console: `http://localhost:9001`
- Mailpit UI: `http://localhost:8025`

---

## Demo Script (Planned — PRD §15)

1. Owner signs in, creates two stores (`Main Branch`, `Station Branch`) and invites staff.
2. Manager receives batch-tracked stock (e.g., milk with near expiry + rice without expiry) from a supplier.
3. Cashier sells items via barcode/keyboard POS (cash + partial credit sale) and prints/saves local receipt.
4. Disable network in DevTools → Cashier completes another sale; header shows `Offline · 1 pending`.
5. Re-enable network → sync worker sends queued command; badge clears to `Synced`.
6. Replay the identical `commandId` via API/DevTools → server returns `DUPLICATE` with original sale ID (no double deduction).
7. Fire two concurrent sales against the last 1 unit → exactly one `201 Created`, one `409 INSUFFICIENT_STOCK`.
8. Trigger offline reconnect with depleted stock → conflict drawer opens with `CONFLICT` payload and resolution choices; inspect append-only `inventory_ledger`.
9. Open low-stock and expiring-stock dashboard + reconciliation check (`0` drift).

### Planned Dev-Only Seed Accounts

> **Dev only.** Never reuse these credentials outside local Docker. Production startup rejects default/weak secrets.

| Email | Dev Password | Role | Store Scope |
|---|---|---|---|
| `owner@lakshmi.example` | `KiranaDev123!` | `OWNER` | All stores in Lakshmi Mart |
| `manager@lakshmi.example` | `KiranaDev123!` | `MANAGER` | Main Bazaar (`main-bazaar`) |
| `cashier@lakshmi.example` | `KiranaDev123!` | `CASHIER` | Main Bazaar |
| `clerk@lakshmi.example` | `KiranaDev123!` | `INVENTORY_CLERK` | Main Bazaar |
| `accountant@lakshmi.example` | `KiranaDev123!` | `ACCOUNTANT` | All stores (read/credit) |
| `platform@kiranaos.example` | `KiranaDev123!` | `PLATFORM_ADMIN` | Cross-org support |

---

## Troubleshooting (Planned Stack)

| Symptom | Likely Cause | Fix |
|---|---|---|
| `EADDRINUSE` on `5432` / `6379` / `9000` | Local service or other Docker stack | Change host port in `.env` + `infra/docker-compose.yml` or stop conflicting container |
| `extension "pg_trgm" does not exist` | App DB role lacks privilege | Run migrations via `DATABASE_MIGRATE_URL` (superuser/owner) |
| API returns `503` on `/ready` | Postgres or Redis not healthy yet | Wait for `docker compose ps` healthy status; check container logs |
| `401` immediately after login in browser | Cookie blocked across mismatching origin/protocol | Match `WEB_ORIGIN` with browser URL (`localhost` vs `127.0.0.1`) |
| Invoice upload fails | MinIO bucket missing | Run `npm run infra:init` (creates private `kiranaos-invoices` bucket) |
| Stale offline queue after schema reset | Browser IndexedDB still holds old commands | Clear site data / use "Export & Clear Local Queue" in DevTools (never in production without review) |
| OCR job stuck or skipped | `OCR_ENABLED=false` or Ollama stopped | Expected by default; fall back to manual purchase entry |

---

## Current Limitations

- CI verified `5,000` synthetic products/batches + k6 20-VU contention in GitHub Actions; the aspirational 100-store / 1,000,000-row local soak benchmark in [docs/PERFORMANCE.md](./docs/PERFORMANCE.md) remains deferred on local hardware.
- Local Windows Docker daemon was offline during final verification; live PostgreSQL/Redis/MinIO/k6 checks rely on GitHub Actions Linux containers (`51318674912`).
- Measured baseline metrics live in [docs/performance/load-test-report.md](./docs/performance/load-test-report.md).
