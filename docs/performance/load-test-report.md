# KiranaOS — Performance & Load-Test Report

## 1. Test Environment

- **Source Run**: GitHub Actions CI (`ubuntu-latest`), run `51318674912` on branch `chore/m6-qa-verify` (`25b2756`)
- **Stack**: PostgreSQL 16 (`pg_trgm` / `citext`), Redis 7, Chainguard MinIO, Mailpit, Node 22/24, Grafana k6 (`grafana/k6:latest`)
- **Rate-Limit Configuration**: `RATE_LIMIT_ENABLED=false` on dedicated benchmark API port (`3002`) during k6 runs; enabled on primary E2E server (`3001`).
- **Scope Caveat**: CI runs in a shared single-runner container environment with 5,000 synthetically seeded products and batches (`PERF_SEED_PRODUCTS=5000`). The 100-store / 1,000,000-row ledger target in `PERFORMANCE.md` was not executed on local hardware (Windows Docker daemon offline in dev environment).

---

## 2. Scale Seeding & EXPLAIN ANALYZE (`5,000` Products + Batches)

Command: `PERF_SEED_PRODUCTS=5000 pnpm db:seed:perf && pnpm db:explain`

| Query | Plan Summary | Planning Time | Execution Time |
|---|---|---:|---:|
| 1. POS catalog + store stock balance join (`LIMIT 50`) | Top-N heapsort + Hash Join over 5,015 store balances | `2.361 ms` | `6.796 ms` |
| 2. FEFO batch deduction scan (`LIMIT 25`) | Top-N heapsort on `expires_at, received_at` | `1.017 ms` | `2.416 ms` |
| 3. Low-stock threshold scan (`LIMIT 50`) | Store balance + product threshold join | `0.594 ms` | `7.670 ms` |
| 4. Daily sales store summary (30d) | Indexed aggregate (`COMPLETED`) | `1.033 ms` | `0.096 ms` |

---

## 3. k6 Load & Concurrency Measurements

| Scenario | VUs / Config | Iterations | Requests | Checks | p95 Latency | Notes |
|---|---|---:|---:|---|---|---|
| `infra/k6/smoke.js` | 5 VUs, 10s | 223 | 685 (`67.2/s`) | 685/685 (100%) | `13.74 ms` | `http_req_failed=0.00%` |
| `infra/k6/sale-contention.js` | 20 VUs, 20 shared iters | 20 | 24 (`84.4/s`) | 100% (`rate==1`) | `185.23 ms` (`p95`) | `setup` seeded 1 unit via `OPENING_STOCK`; all 20 concurrent `POST /sales` returned `201` or `409`; `teardown` verified `balance.quantityOnHand == 0` (`0` negative stock / `5xx`) |

---

## 4. End-to-End & Accessibility Verification

- **Playwright (`pnpm test:e2e`, `E2E_FULL=1`)**: `5/5` passed (`a11y.spec.ts` 2/2 WCAG 2.1 AA axe clean, `kiranaos-e2e.spec.ts` 1/1 online POS + Chromium offline IndexedDB queue & reconnect sync + reports, `visual-qa.spec.ts` 2/2 desktop 1280px & mobile 375px `scrollWidth <= clientWidth`).
- **Vitest Unit & Integration**: `packages/config` (4/4), `packages/contracts` (6/6), `packages/ui` (1/1), `apps/worker` (26/26), `apps/web` (8/8), `apps/api` (27/27 against live PG16/Redis7) — `72/72` passed.
