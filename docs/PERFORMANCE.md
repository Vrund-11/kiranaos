# KiranaOS — Performance & Load-Testing Spec

> **Status:** CI-verified baseline metrics (`5,000` synthetic products + batches, `EXPLAIN ANALYZE`, k6 `smoke.js` + `sale-contention.js`) recorded in [docs/performance/load-test-report.md](./performance/load-test-report.md) from GitHub Actions run `51318674912`. Full 100-store / 1M-row local hardware soak remains unmeasured (Windows Docker offline during verification).

---

## 1. Portfolio Validation Targets (**UNMEASURED**)

Sources: [kiranaos-prd-techspec.md](./kiranaos-prd-techspec.md) §12 and [00-build-playbook.md](../../00-build-playbook.md).

| Metric | Target | Measured | Status |
|---|---|---|---|
| Seeded tenant stores | 100 stores | — | **UNMEASURED** |
| Seeded `inventory_ledger` rows | 1,000,000 rows | — | **UNMEASURED** |
| Seeded `products` | ≥ 10,000 SKUs (shared/per org realistic mix) | — | **UNMEASURED** |
| Concurrent sale requests (spread SKUs) | 500 concurrent requests | — | **UNMEASURED** |
| Simultaneous requests on same hot SKU | 100 concurrent requests | — | **UNMEASURED** |
| Duplicate command application | 0 | — | **UNMEASURED** |
| Negative stock violations (strict stores) | 0 | — | **UNMEASURED** |
| Reconciliation drift post-load | 0 rows | — | **UNMEASURED** |
| Product search latency (p95) | `< 300 ms` | — | **UNMEASURED** |
| Normal API read/write latency (p95) | `< 500 ms` | — | **UNMEASURED** |
| Background jobs throughput (playbook ref) | 100 jobs / min | — | **UNMEASURED** |
| Daily report generation | Asynchronous via BullMQ (non-blocking API) | — | **UNMEASURED** |

---

## 2. Reproducible Benchmark Plan (Milestone 6)

### 2.1 Scale Seed
Planned command: `npm run db:seed:scale` (refuses to run in `production`).
- Creates 10 orgs × 10 stores = **100 stores** (or 1 primary benchmark org + 9 multi-tenant isolation orgs — specify flag `--stores=100 --ledger=1000000`).
- Populates realistic products (mix of `pcs`/`kg`/`l`, expiring/non-expiring), active batches, `stock_balances`, and **1,000,000 `inventory_ledger`** rows inserted via batched `COPY` / chunked multi-row `INSERT` (never 1M individual round trips).
- Runs `ANALYZE;` after seeding so PostgreSQL planner stats are accurate.

### 2.2 Planned k6 Scenarios (`tests/load/`)
| Script | Workload | Key Thresholds / Assertions |
|---|---|---|
| `smoke.js` | 5 VUs, 30s — health, login, list products, 1 sale | `http_req_failed == 0%` |
| `product-search.js` | 50–200 VUs, 2 min — mix of exact barcode lookup & fuzzy `pg_trgm` name/SKU searches across 100 stores | `p(95) < 300ms`, `p(99) < 750ms`, error `< 1%` |
| `concurrent-sales.js` | 500 concurrent requests across stocked SKUs with unique `Idempotency-Key` | 0× `5xx`, 0 negative stock, `0` drift on post-run reconciliation |
| `hot-sku.js` | 100 simultaneous requests targeting 1 SKU stocked with `qty = 10` | Exactly `10× 201`, `90× 409`, 0× `5xx`, 0 deadlocks, final balance = `0` |
| `sync-batch.js` | 50 devices pushing 20-command batches incl. duplicate replays & intentional conflicts | 0 duplicate deductions, deterministic `DUPLICATE`/`CONFLICT` counts |

Planned commands (disable/raise rate limiter strictly via `RATE_LIMIT_ENABLED=false` in isolated local benchmark run, and note it in report!):
```bash
docker compose -f infra/docker-compose.yml up -d
npm run db:migrate && npm run db:seed:scale
RATE_LIMIT_ENABLED=false npm run start:prod-local   # API + Worker in built JS mode (not tsx watch!)
k6 run --summary-export=docs/performance/product-search.json tests/load/product-search.js
k6 run --summary-export=docs/performance/concurrent-sales.json tests/load/concurrent-sales.js
k6 run --summary-export=docs/performance/hot-sku.json tests/load/hot-sku.js
# Mandatory post-load correctness check:
curl -H "Authorization: Bearer $OWNER_TOKEN" "http://localhost:3001/api/v1/inventory/reconciliation"
```

---

## 3. Hardware & Environment Disclosure Template

Fill in when running Milestone 6 inside `docs/performance/load-test-report.md`:

- **Date / Git SHA:** `<YYYY-MM-DD / sha>`
- **OS / Kernel:** `<e.g., Windows 11 WSL2 Ubuntu 24.04 / Linux>`
- **CPU / Cores:** `<model, physical/logical cores>`
- **RAM / Disk:** `<GB RAM, NVMe/SSD>`
- **Docker Resource Limits:** `<CPUs, RAM assigned to PG/Redis>`
- **Node / Postgres / Redis / k6 versions:** `<exact versions>`
- **PG Tuning:** `<shared_buffers, work_mem, max_connections, app pool max>`
- **Optional Ollama Model (if OCR/AI benchmarked):** `<model tag, RAM/VRAM required, CPU vs GPU>` *(core API tests run with `OCR_ENABLED=false`)*

---

## 4. Load-Test Report Template (`docs/performance/load-test-report.md`)

| Scenario | VUs / Req | Duration | RPS | p50 | p95 | p99 | 4xx (Expected) | 5xx | Drift Rows | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| `product-search.js` | — | — | — | — | — | — | — | — | N/A | **UNMEASURED** |
| `concurrent-sales.js` | — | — | — | — | — | — | — | — | — | **UNMEASURED** |
| `hot-sku.js` | — | — | — | — | — | — | — | — | — | **UNMEASURED** |
| `sync-batch.js` | — | — | — | — | — | — | — | — | — | **UNMEASURED** |

---

## 5. Bottlenecks to Watch & Tuning Plan

1. **PG connection pool exhaustion:** 500 concurrent HTTP requests competing for default `pool.max = 10–20`. Tune `pg.Pool` `max` conservatively (e.g., `20–40`) and keep sale tx duration short (zero network/Redis/MinIO calls inside tx!).
2. **`pg_trgm` fuzzy search on short strings (1–2 chars):** Enforce prefix `ILIKE 'ab%'` or minimum 3 chars for trigram index; verify with `EXPLAIN (ANALYZE, BUFFERS)`.
3. **Hot-SKU row-lock queuing:** `FOR UPDATE` serializes 100 sales cleanly; verify `lock_timeout = 3000ms` handles worst-case burst without spurious `55P03` errors.
4. **Ledger scan cost at 1M+ rows:** Reconciliation query uses covering index `(store_id, product_id) INCLUDE (quantity_delta)` for index-only scan; consider annual range partitioning only if table exceeds ~50M rows.
5. **Outbox table bloat:** Daily cleanup deletes `PUBLISHED` rows >30 days; partial index `WHERE status = 'PENDING'` keeps polling O(pending).
6. **Laptop noise caveat:** Running API, Worker, Postgres, Redis, and k6 on one developer machine shares CPU/disk I/O — report local numbers explicitly as single-host baselines, not production capacity claims.
