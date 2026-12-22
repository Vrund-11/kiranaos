# KiranaOS — Security & Operations

> **Status:** Target security & ops baseline (code/infra not yet implemented). Production hosting does **not** exist yet. Keep all local defaults dev-only and never commit secrets.

---

## 1. Authentication & Session Security

- **Password Hashing:** Argon2id via `@node-rs/argon2` (`memoryCost: 65536` [64 MiB], `timeCost: 3`, `parallelism: 1`). Minimum password length 10 chars (zxcvbn/weak-list check optional post-MVP). Generic login failure error (`401`) prevents email enumeration.
- **Access Token:** Short-lived JWT (`HS256` or `EdDSA`, **15 min TTL**), claims `{ sub, orgId, sid, roleScopes, isPlatformAdmin }`, stored **in JS memory only** (never `localStorage`, `sessionStorage`, or `IndexedDB`).
- **Refresh Token Rotation:** Opaque 256-bit random token stored server-side as `HMAC-SHA256(JWT_REFRESH_PEPPER, token)` in `refresh_sessions`, sent via cookie:
  - `HttpOnly; SameSite=Lax; Path=/api/v1/auth; Max-Age=1209600` (14 days)
  - `Secure=true` whenever `NODE_ENV=production` (or non-localhost HTTPS).
- **Reuse Detection:** Presenting a previously revoked refresh token immediately revokes every session sharing that `family_id` and emits a security log event (`auth.refresh_reuse_detected`).
- **CSRF Mitigation:** `SameSite=Lax` cookie + require custom header `X-Requested-With: KiranaOS` (or strict `Origin` header match against `WEB_ORIGIN`) on `/auth/refresh` and `/auth/logout`. State-changing API routes use `Authorization: Bearer` header (immune to ambient cookie CSRF).
- **Revocation:** Disabling a user or revoking a membership deletes/revokes their `refresh_sessions` immediately; short access JWT TTL bounds residual window to ≤15 min (optional Redis `sid` denylist for instant cutoff).

---

## 2. Tenant & Store-Level Isolation (Defense in Depth)

1. **Auth Plugin:** Extracts `orgId` and verified `storeScopes[]` from DB-checked membership context (never trusts `organisationId` in request body/query!).
2. **Service/Repository Contract:** Every tenant query requires `organisationId` as its first explicit parameter; store-scoped roles additionally require `storeId IN (allowedStoreIds)`.
3. **Database Structural Guard:** Composite foreign keys `(organisation_id, id)` prevent cross-org references (`sales`, `products`, `batches`, `stores`, `customers`, `categories`, `suppliers`) even if application code has a bug.
4. **Error Hygiene:** Accessing another org's resource UUID returns `404 NOT_FOUND` (no existence leak). Accessing another store in the same org returns `403 FORBIDDEN`.
5. **Platform Admin:** Cross-org endpoints live strictly under `/api/v1/admin/*`, require `users.is_platform_admin = true`, and write audit logs for every access.

---

## 3. Offline Device Storage Risks & Mitigations

| Risk | Policy / Mitigation |
|---|---|
| Stolen/shared tablet reads credentials | **ZERO passwords, password hashes, access JWTs, or refresh tokens in IndexedDB / `localStorage` / CacheStorage.** Service worker only caches static app shell assets (`js/css/icons/fonts`), never `/api/v1/*` JSON responses! |
| Logout leaves business data or drops unsynced sales | On explicit **Sign Out**: if `commands` has `LOCAL_QUEUED` or `CONFLICT` rows, UI blocks silent logout with modal: *"N unsynced sales exist. Sync now or confirm supervisor discard."* After confirming (or when queue is `0`), **wipe** `catalog_snapshot`, `stock_snapshot`, `customers_snapshot`, `local_receipts`, and cache; wipe `commands` only after sync/explicit discard. |
| Shared counter tablet (Cashier A → B) | **Caveat:** If an optional fast "Switch Cashier / Lock POS PIN" UX is ever added post-MVP, a 4-digit local PIN is **only a casual shift-switch convenience** — NOT a cryptographic security boundary against someone with DevTools/physical OS access. Full shift changes must re-authenticate against the server. |
| Tampered offline command price/total | Server ignores client prices/totals and computes authoritative values from DB during `POST /sync/commands`. |
| Unbounded IndexedDB growth | Keep `local_receipts` capped (last 100 synced receipts, pruned on sync); retain unsynced/conflicted commands until resolved. |

---

## 4. API Hardening & Upload Limits

- **Headers:** `@fastify/helmet` (CSP restricted to self, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`).
- **CORS:** Exact allowlist `WEB_ORIGIN` (no `*` with credentials).
- **Rate Limits (`@fastify/rate-limit`, Redis-backed with IP fallback):**
  - `POST /api/v1/auth/login`: 10 req / min / IP+email
  - `POST /api/v1/sync/commands`: 30 req / min / device
  - General API: 300 req / min / user (tunable for load testing via explicit env flag in test env only)
- **Invoice File Uploads (`POST /api/v1/files/invoices`):**
  - Max size: **10 MB** (`413 FILE_TOO_LARGE`).
  - Allowed MIME + **magic-byte sniff** (`file-type`): `image/jpeg`, `image/png`, `image/webp`, `application/pdf`. SVG/HTML/executables rejected (`415`).
  - Object key: `<orgId>/<storeId>/<uuid>.<ext>` (never user filename).
  - Stored in **private** MinIO bucket; downloads use short-lived pre-signed URLs (5 min) with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff`.
  - OCR worker processes files with timeout & memory cap; temp files deleted post-job.

---

## 5. Structured Logging & PII Scrubbing (Pino)

- JSON logs with `requestId`, `orgId`, `storeId`, `userId`, `route`, `statusCode`, `durationMs`.
- **Mandatory Pino `redact` paths:**
  `req.headers.authorization`, `req.headers.cookie`, `res.headers["set-cookie"]`, `*.password`, `*.passwordHash`, `*.accessToken`, `*.refreshToken`, `*.email`, `*.phone`, `*.address`, `*.invoiceFileBytes`.
- Stack traces omitted from HTTP error responses (`requestId` returned instead).
- Never log full `payload_json` of customer/credit commands at `info` level.

---

## 6. `.env.example` Template

```dotenv
# Runtime
NODE_ENV=development
LOG_LEVEL=info
API_PORT=3001
WEB_ORIGIN=http://localhost:5173
TRUST_PROXY=false

# PostgreSQL (dev only — production MUST use strong unique secrets)
DATABASE_URL=postgresql://kirana:kirana_dev@localhost:5432/kiranaos
DATABASE_MIGRATE_URL=postgresql://kirana_admin:kirana_admin_dev@localhost:5432/kiranaos

# Redis
REDIS_URL=redis://localhost:6379

# Auth Secrets (prod startup FAILS if default or < 32 chars)
JWT_ACCESS_SECRET=dev_only_replace_me_with_32plus_random_bytes_access
JWT_REFRESH_PEPPER=dev_only_replace_me_with_32plus_random_bytes_pepper
ACCESS_TOKEN_TTL_SEC=900
REFRESH_TOKEN_TTL_DAYS=14

# MinIO (local S3-compatible invoice & export storage)
MINIO_ENDPOINT=http://localhost:9000
MINIO_ACCESS_KEY=minioadmin
MINIO_SECRET_KEY=minioadmin
MINIO_BUCKET=kirana-invoices
MINIO_REGION=us-east-1
MAX_UPLOAD_BYTES=10485760

# Mailpit (local SMTP capture)
SMTP_HOST=localhost
SMTP_PORT=1025
SMTP_FROM=noreply@kiranaos.local

# Optional AI / OCR (disabled by default; core app works fully without)
OCR_ENABLED=false
OLLAMA_URL=http://localhost:11434
OLLAMA_MODEL=llama3.2:3b

# Policy / Misc
DEFAULT_SYNC_BATCH_MAX=50
OUTBOX_POLL_INTERVAL_MS=1000
RATE_LIMIT_ENABLED=true
```

---

## 7. Health, Graceful Shutdown & DLQ Operations

- **`GET /health`:** Pure process liveness (`200`), zero dependency checks.
- **`GET /ready`:** Checks Postgres `SELECT 1` (timeout 2s) and Redis `PING`. Returns `503` if Postgres fails; `200` with `{ postgres: "ok", redis: "degraded" }` if only Redis is down (sales still commit safely via Postgres + outbox).
- **Graceful Shutdown:** On `SIGTERM`/`SIGINT`, API stops accepting new connections, waits up to 10s for in-flight requests, closes PG pool & Redis. Worker stops claiming new outbox/BullMQ jobs, finishes active jobs (up to 15s), closes cleanly.
- **Dead-Letter Queue (DLQ):** BullMQ jobs exceeding max retries stay in failed set + emit `JOB_DLQ` row in `notifications` (visible to `PLATFORM_ADMIN` at `/admin/dlq`). Replay via `POST /api/v1/admin/dlq/:queue/:jobId/retry` only after root cause resolved (all handlers are idempotent).

---

## 8. Backups & Restore Runbook (Local / Future VPS)

```bash
# Backup (PostgreSQL custom format + gzip)
pg_dump -Fc -h localhost -U kirana_admin -d kiranaos -f "backups/kiranaos_$(date +%Y%m%d_%H%M%S).dump"

# Verify dump integrity
pg_restore --list backups/kiranaos_YYYYMMDD_HHMMSS.dump | head -n 40

# Restore into clean DB (always drill quarterly on a scratch DB!)
createdb -h localhost -U kirana_admin kiranaos_restore_test
pg_restore --no-owner --role=kirana_admin -d kiranaos_restore_test backups/kiranaos_YYYYMMDD_HHMMSS.dump

# MinIO bucket mirror
mc mirror local/kirana-invoices backups/minio_invoices/
```
Planned post-restore verification: run `GET /api/v1/inventory/reconciliation` across all stores and confirm `0` drift rows.

---

## 9. Local & Portfolio Limitations (Honest Disclosure)

- Local Docker Compose uses plaintext HTTP (`localhost`), default dev DB/MinIO credentials, and Mailpit SMTP sink.
- No off-site encrypted backup automation, KMS/HSM secret vault, WAF/DDoS protection, or central SIEM log aggregation.
- Single-node PostgreSQL/Redis means no HA failover in local setup.
- Dependency security scans (`npm audit`) and SAST/DAST are not yet configured because application code does not exist yet.
