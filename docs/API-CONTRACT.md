# KiranaOS — API Contract (`/api/v1`)

> **Status:** Target API contract (endpoints not yet implemented). Will be generated and verified against OpenAPI 3.1 via `@fastify/swagger` at `GET /docs` and `GET /docs/json`. All money fields are integer minor units (`*Minor`); all quantities are exact decimal strings in `baseUnit` (or `inputUnit` when paired).

---

## 1. Conventions

- **Base URL:** `/api/v1` (except unversioned probes `GET /health`, `GET /ready`).
- **Content-Type:** `application/json` (except `POST /files/invoices` using `multipart/form-data`).
- **Auth:** `Authorization: Bearer <accessJwt>` (15 min TTL, held in JS memory). Refresh cookie `kirana_rt` (`HttpOnly`, `SameSite=Lax`, `Secure` outside localhost, path `/api/v1/auth`).
- **Request Tracing:** `X-Request-Id` header echoed on every response (UUIDv4 generated if omitted).
- **Idempotency:** Required header `Idempotency-Key` (8–128 chars, e.g. UUID) on stock/money mutations marked **Yes** below.
  - Same key + identical canonical payload SHA-256 → replays original HTTP status & body (with header `X-Idempotent-Replay: true`).
  - Same key + different payload hash → `422 Unprocessable Entity` (`IDEMPOTENCY_KEY_REUSED`).
  - Concurrent in-flight same key → `409 Conflict` (`IDEMPOTENCY_IN_PROGRESS`).
- **Cursor Pagination:** `?cursor=<opaque-base64url>&limit=50` (default `50`, max `200`). Never offset-paginate ledger/sales. Response wrapper:
  ```json
  { "data": [], "page": { "nextCursor": "eyJ0Ijoi...", "hasMore": true } }
  ```
- **Store Scope:** For store-scoped roles (`MANAGER`, `CASHIER`, `INVENTORY_CLERK`), `storeId` must match an active `memberships` row; foreign store or org IDs return `403` (missing membership for requested `storeId`) or `404` (resource belongs to another org — never leaks existence).
- **Server-Authoritative Totals:** Client-submitted `totalAmountMinor`, `taxMinor`, or `unitPriceMinor` on sales are **ignored** (unless explicit schema rejects unknown fields; sales items accept only `productId`, `inputUnit`, `inputQuantity`, optional `discountMinor` gated by role).

---

## 2. Error Envelope & Codes

```json
{
  "error": {
    "code": "INSUFFICIENT_STOCK",
    "message": "Available sellable stock is below requested quantity.",
    "details": { "productId": "p_...", "requested": "3.0000", "available": "1.0000" },
    "requestId": "9a1f2c3d-4e5b-4a6b-8c7d-0123456789ab"
  }
}
```

| HTTP | Code | Meaning |
|---|---|---|
| `400` | `VALIDATION_ERROR` | Zod schema failure (`details.issues`) |
| `401` | `UNAUTHENTICATED` / `TOKEN_EXPIRED` | Missing/invalid/expired JWT or revoked refresh family |
| `403` | `FORBIDDEN` | Role or store scope denies action |
| `404` | `NOT_FOUND` | Missing resource or foreign-org resource |
| `409` | `INSUFFICIENT_STOCK` | Non-negative stock guard blocked sale/transfer/adjustment |
| `409` | `CREDIT_LIMIT_EXCEEDED` | Credit sale exceeds customer `credit_limit_minor` |
| `409` | `INVALID_STATE_TRANSITION` | Illegal PO / transfer / sale status change |
| `409` | `DUPLICATE_KEY` | Unique SKU / barcode / email / PO number collision |
| `409` | `VERSION_CONFLICT` | Optimistic `expectedVersion` mismatch |
| `413` | `FILE_TOO_LARGE` | Invoice upload exceeds 10 MB |
| `415` | `UNSUPPORTED_MEDIA_TYPE` | Invalid MIME/magic bytes |
| `422` | `IDEMPOTENCY_KEY_REUSED` / `INVALID_UNIT_CONVERSION` | Key hash mismatch or non-terminating/unknown unit |
| `429` | `RATE_LIMITED` | Too many requests (`Retry-After` header set) |
| `503` | `DEPENDENCY_UNAVAILABLE` | DB/MinIO unavailable |

---

## 3. Endpoint Inventory

### 3.1 Health & Auth
| Method | Path | Roles | Idem | Notes |
|---|---|---|---|---|
| `GET` | `/health` | Public | No | Liveness (`200 { status: "ok" }`) |
| `GET` | `/ready` | Public | No | Checks Postgres (`SELECT 1`) + Redis ping (`503` if PG down; `degraded` if Redis down) |
| `POST` | `/api/v1/auth/login` | Public | No | Returns `{ accessToken, user, memberships }`, sets `kirana_rt` cookie; rate-limited |
| `POST` | `/api/v1/auth/refresh` | Cookie | No | Rotates refresh token; detects reuse & revokes family |
| `POST` | `/api/v1/auth/logout` | Any auth | No | Revokes current session & clears cookie |
| `GET` | `/api/v1/auth/me` | Any auth | No | Current user, org, memberships, store scopes |
| `POST` | `/api/v1/auth/devices` | `OWNER`, `MANAGER`, `CASHIER` | No | Registers POS `deviceId` scoped to store for offline sync |

### 3.2 Platform Admin, Organisation, Stores & Staff
| Method | Path | Roles | Idem | Notes |
|---|---|---|---|---|
| `GET` | `/api/v1/admin/organisations` | `PLATFORM_ADMIN` | No | Cursor list of orgs |
| `POST` | `/api/v1/admin/organisations` | `PLATFORM_ADMIN` | Yes | Provisions org + initial owner invite |
| `PATCH` | `/api/v1/admin/organisations/:orgId/status` | `PLATFORM_ADMIN` | No | `ACTIVE \| SUSPENDED` |
| `GET` | `/api/v1/admin/dlq` | `PLATFORM_ADMIN` | No | Failed BullMQ jobs metadata (no PII) |
| `POST` | `/api/v1/admin/dlq/:queue/:jobId/retry` | `PLATFORM_ADMIN` | Yes | Re-queues failed job |
| `GET` | `/api/v1/organisation` | Org members | No | Currency, tax mode, timezone, business hours |
| `PATCH` | `/api/v1/organisation` | `OWNER` | No | Update settings |
| `GET` | `/api/v1/stores` | Org members | No | Filtered to user's allowed stores |
| `POST` | `/api/v1/stores` | `OWNER` | Yes | Create branch |
| `PATCH` | `/api/v1/stores/:storeId` | `OWNER` | No | Edit branch / `allowNegativeStock` toggle (audited) |
| `GET` | `/api/v1/staff` | `OWNER`, `MANAGER` (own store) | No | List memberships |
| `POST` | `/api/v1/staff/invites` | `OWNER` | Yes | Invite user with role + store scope (Mailpit in dev) |
| `PATCH` | `/api/v1/staff/:membershipId` | `OWNER` | No | Change role/store/status (`REVOKED` kills sessions) |

### 3.3 Catalogue & Suppliers
| Method | Path | Roles | Idem | Notes |
|---|---|---|---|---|
| `GET` | `/api/v1/categories` | All org roles | No | List categories |
| `POST` / `PATCH` | `/api/v1/categories` / `/:categoryId` | `OWNER`, `MANAGER` | No | Manage categories |
| `GET` | `/api/v1/suppliers` | `OWNER`, `MANAGER`, `INVENTORY_CLERK`, `ACCOUNTANT` | No | Cursor search |
| `POST` / `PATCH` | `/api/v1/suppliers` / `/:supplierId` | `OWNER`, `MANAGER` | No | Manage suppliers |
| `GET` | `/api/v1/products` | All org roles | No | `?search=&barcode=&categoryId=&storeId=&active=&cursor=` |
| `GET` | `/api/v1/products/:productId` | All org roles | No | Includes units, suppliers, optional store balance |
| `POST` | `/api/v1/products` | `OWNER`, `MANAGER` | Yes | Org-unique `sku` / `barcode` |
| `PATCH` | `/api/v1/products/:productId` | `OWNER`, `MANAGER` | No | Checks optional `expectedVersion` |
| `POST` | `/api/v1/products/:productId/units` | `OWNER`, `MANAGER` | No | Add unit conversion rule |
| `DELETE` | `/api/v1/products/:productId/units/:unitId` | `OWNER`, `MANAGER` | No | Remove unused unit |
| `POST` | `/api/v1/products/:productId/suppliers` | `OWNER`, `MANAGER` | No | Link supplier |

### 3.4 Purchases & Invoice Files
| Method | Path | Roles | Idem | Notes |
|---|---|---|---|---|
| `GET` | `/api/v1/purchases` | `OWNER`, `MANAGER`, `INVENTORY_CLERK`, `ACCOUNTANT` | No | `?storeId=&supplierId=&status=&cursor=` |
| `GET` | `/api/v1/purchases/:purchaseId` | Same | No | PO + receipts |
| `POST` | `/api/v1/purchases` | `OWNER`, `MANAGER` | Yes | Creates PO (`DRAFT \| ORDERED`) |
| `POST` | `/api/v1/purchases/:purchaseId/receive` | `OWNER`, `MANAGER`, `INVENTORY_CLERK` | Yes | Partial or full receive; creates batches + ledger + balance |
| `POST` | `/api/v1/purchases/:purchaseId/cancel` | `OWNER`, `MANAGER` | No | Only from `DRAFT`/`ORDERED` |
| `POST` | `/api/v1/files/invoices` | `OWNER`, `MANAGER`, `INVENTORY_CLERK` | Yes | Multipart ≤10 MB; stores MinIO; triggers OCR if `OCR_ENABLED=true` |
| `GET` | `/api/v1/files/:fileId` | Same (org/store) | No | Returns short-lived signed URL + OCR draft JSON |

### 3.5 Inventory, Adjustments, Transfers & Reconciliation
| Method | Path | Roles | Idem | Notes |
|---|---|---|---|---|
| `GET` | `/api/v1/inventory/:productId` | All store roles, `OWNER`, `ACCOUNTANT` | No | `?storeId=`; balance + active batches + recent ledger |
| `GET` | `/api/v1/inventory/low-stock` | Same | No | `?storeId=&cursor=` (`quantity_on_hand <= reorder_level`) |
| `GET` | `/api/v1/inventory/expiring` | Same | No | `?storeId=&days=30&includeExpired=true&cursor=` |
| `GET` | `/api/v1/inventory/ledger` | `OWNER`, `MANAGER`, `INVENTORY_CLERK`, `ACCOUNTANT` | No | `?storeId=&productId=&from=&to=&eventType=&cursor=` |
| `POST` | `/api/v1/stock-adjustments` | `OWNER`, `MANAGER`, `INVENTORY_CLERK` | Yes | Batch/qty adjustment with mandatory `reasonCode` |
| `GET` | `/api/v1/stock-transfers` | `OWNER`, `MANAGER`, `INVENTORY_CLERK` | No | `?storeId=&status=&cursor=` |
| `POST` | `/api/v1/stock-transfers` | `OWNER`, `MANAGER` | Yes | Create `DRAFT` transfer |
| `POST` | `/api/v1/stock-transfers/:transferId/dispatch` | `OWNER`, `MANAGER`, `INVENTORY_CLERK` (source) | Yes | Deducts source atomically (`TRANSFER_OUT`) |
| `POST` | `/api/v1/stock-transfers/:transferId/receive` | `OWNER`, `MANAGER`, `INVENTORY_CLERK` (dest) | Yes | Increments dest atomically (`TRANSFER_IN`) |
| `POST` | `/api/v1/stock-transfers/:transferId/cancel` | `OWNER`, `MANAGER` | No | From `DRAFT` only |
| `GET` | `/api/v1/inventory/reconciliation` | `OWNER`, `MANAGER`, `ACCOUNTANT` | No | `?storeId=`; reports ledger vs balance vs batch drift |
| `POST` | `/api/v1/inventory/reconciliation/repair` | `OWNER` | Yes | Applies explicit `RECONCILIATION_REPAIR` entry (audited) |

### 3.6 Sales & Customer Credit
| Method | Path | Roles | Idem | Notes |
|---|---|---|---|---|
| `POST` | `/api/v1/sales` | `OWNER`, `MANAGER`, `CASHIER` | Yes | Atomic sale, FEFO/FIFO deduction, credit debit, outbox |
| `GET` | `/api/v1/sales` | `OWNER`, `MANAGER`, `CASHIER` (own/store), `ACCOUNTANT` | No | `?storeId=&from=&to=&paymentStatus=&cursor=` |
| `GET` | `/api/v1/sales/:saleId` | Same | No | Full receipt breakdown |
| `POST` | `/api/v1/sales/:saleId/void` | `OWNER`, `MANAGER` | Yes | Reverses stock + credit via `SALE_VOID` / `VOID_CREDIT` |
| `GET` / `POST` / `PATCH` | `/api/v1/customers` / `/:customerId` | `OWNER`, `MANAGER`, `CASHIER` (read/create basic), `ACCOUNTANT` (read) | No | Credit limit edits: `OWNER`/`MANAGER` only |
| `GET` | `/api/v1/customers/:customerId/ledger` | `OWNER`, `MANAGER`, `ACCOUNTANT`, `CASHIER` (read balance) | No | `?cursor=` |
| `POST` | `/api/v1/customers/:customerId/payments` | `OWNER`, `MANAGER`, `ACCOUNTANT` | Yes | Partial/full repayment |

### 3.7 Sync, Reports, Exports & Notifications
| Method | Path | Roles | Idem | Notes |
|---|---|---|---|---|
| `POST` | `/api/v1/sync/commands` | `OWNER`, `MANAGER`, `CASHIER`, `INVENTORY_CLERK` | By `commandId` | Batch ≤50 commands; returns mixed outcome array |
| `GET` | `/api/v1/sync/changes` | Same | No | `?storeId=&cursor=&limit=200` (products, units, balances, customers) |
| `GET` | `/api/v1/sync/conflicts` | `OWNER`, `MANAGER`, `CASHIER` (own device) | No | `?storeId=&status=CONFLICT` |
| `POST` | `/api/v1/sync/conflicts/:commandId/resolve` | `OWNER`, `MANAGER` (`CASHIER` only for `VOID`/`ADJUST_QTY` no-override) | Yes | `ADJUST_QTY \| PARTIAL \| VOID \| OVERRIDE` |
| `GET` | `/api/v1/reports/sales` | `OWNER`, `MANAGER`, `ACCOUNTANT` | No | `?storeId=&from=&to=` |
| `GET` | `/api/v1/reports/inventory` | Same | No | Stock valuation, low-stock, expiry summary |
| `GET` | `/api/v1/reports/movers` | Same | No | Fast/slow moving products |
| `GET` | `/api/v1/reports/suppliers` | Same | No | Supplier purchase history |
| `GET` | `/api/v1/reports/credit-aging` | `OWNER`, `MANAGER`, `ACCOUNTANT` | No | 0–30 / 31–60 / 61+ day buckets |
| `GET` | `/api/v1/reports/store-comparison` | `OWNER`, `ACCOUNTANT` | No | Cross-branch KPIs |
| `GET` | `/api/v1/reports/reorder-hints` | `OWNER`, `MANAGER`, `INVENTORY_CLERK` | No | Transparent moving-average formula |
| `POST` | `/api/v1/reports/exports` | `OWNER`, `MANAGER`, `ACCOUNTANT` | Yes | Enqueues BullMQ CSV job (`202 Accepted`) |
| `GET` | `/api/v1/notifications` | Any org auth | No | `?unreadOnly=true&cursor=` |
| `PATCH` | `/api/v1/notifications/:id/read` | Any org auth | No | Marks read |

---

## 4. Request / Response Examples

### 4.1 Receive Purchase (`POST /api/v1/purchases/:purchaseId/receive`)
Headers: `Authorization: Bearer ...`, `Idempotency-Key: rcv-01j9x5a`
```json
{
  "storeId": "11111111-1111-4111-8111-111111111111",
  "invoiceNumber": "SUP-2026-441",
  "items": [
    {
      "productId": "22222222-2222-4222-8222-222222222222",
      "inputUnit": "kg",
      "inputQuantity": "20",
      "unitCostMinor": 5200,
      "batchNumber": "RICE-2026A",
      "expiresAt": null
    },
    {
      "productId": "33333333-3333-4333-8333-333333333333",
      "inputUnit": "pcs",
      "inputQuantity": "12",
      "unitCostMinor": 2800,
      "batchNumber": "MILK-1225",
      "expiresAt": "2026-12-28"
    }
  ]
}
```
`201 Created`:
```json
{
  "receiptId": "44444444-4444-4444-8444-444444444444",
  "purchaseOrderId": "55555555-5555-4555-8555-555555555555",
  "purchaseStatus": "PARTIALLY_RECEIVED",
  "currency": "INR",
  "subtotalMinor": 137600,
  "taxMinor": 0,
  "totalAmountMinor": 137600,
  "batchesCreated": [
    { "batchId": "b1...", "productId": "2222...", "quantity": "20.0000" },
    { "batchId": "b2...", "productId": "3333...", "quantity": "12.0000", "expiresAt": "2026-12-28" }
  ]
}
```

### 4.2 Create Sale (`POST /api/v1/sales`)
Headers: `Idempotency-Key: sale-01j9x5b`
```json
{
  "storeId": "11111111-1111-4111-8111-111111111111",
  "customerId": "66666666-6666-4666-8666-666666666666",
  "paymentMethod": "SPLIT",
  "amountPaidMinor": 5000,
  "items": [
    { "productId": "22222222-2222-4222-8222-222222222222", "inputUnit": "g", "inputQuantity": "500" },
    { "productId": "33333333-3333-4333-8333-333333333333", "inputUnit": "pcs", "inputQuantity": "2" }
  ]
}
```
*(Client-supplied totals are never accepted; server computes exact prices, tax, and credit remainder.)*

`201 Created`:
```json
{
  "saleId": "77777777-7777-4777-8777-777777777777",
  "receiptNumber": "MAIN-000142",
  "currency": "INR",
  "taxMode": "INCLUSIVE",
  "subtotalMinor": 10000,
  "discountMinor": 0,
  "taxMinor": 476,
  "totalAmountMinor": 10000,
  "amountPaidMinor": 5000,
  "amountCreditMinor": 5000,
  "paymentStatus": "PARTIAL",
  "customerBalanceAfterMinor": 15000,
  "items": [
    { "productId": "2222...", "batchId": "b1...", "quantity": "0.5000", "unitPriceMinor": 6400, "taxMinor": 152, "lineTotalMinor": 3200 },
    { "productId": "3333...", "batchId": "b2...", "quantity": "2.0000", "unitPriceMinor": 3400, "taxMinor": 324, "lineTotalMinor": 6800 }
  ],
  "createdAt": "2026-12-22T12:00:00.000Z"
}
```

### 4.3 Credit Repayment (`POST /api/v1/customers/:customerId/payments`)
Headers: `Idempotency-Key: pay-01j9x5c`
```json
{
  "storeId": "11111111-1111-4111-8111-111111111111",
  "amountMinor": 10000,
  "method": "CASH",
  "referenceNote": "Settled partial balance"
}
```
`201 Created`:
```json
{
  "paymentId": "88888888-8888-4888-8888-888888888888",
  "creditEntryId": "99999999-9999-4999-8999-999999999999",
  "customerId": "66666666-6666-4666-8666-666666666666",
  "currency": "INR",
  "amountMinor": 10000,
  "balanceAfterMinor": 5000
}
```

### 4.4 Stock Transfer (`POST /api/v1/stock-transfers` → `/:id/dispatch`)
Create (`POST /api/v1/stock-transfers`):
```json
{
  "fromStoreId": "11111111-1111-4111-8111-111111111111",
  "toStoreId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "notes": "Morning replenishment",
  "items": [{ "productId": "33333333-3333-4333-8333-333333333333", "quantityRequested": "6" }]
}
```
`201 Created` returns `{ transferId, transferNumber: "TR-00018", status: "DRAFT", ... }`. Calling `POST /api/v1/stock-transfers/:transferId/dispatch` atomically locks `(store_id, product_id)` sorted ASC, deducts source batches (`TRANSFER_OUT`), sets `status: "DISPATCHED"`.

### 4.5 Offline Sync Batch (`POST /api/v1/sync/commands`) — Mixed Outcomes
Request:
```json
{
  "deviceId": "dev_counter1",
  "storeId": "11111111-1111-4111-8111-111111111111",
  "commands": [
    {
      "commandId": "dev_counter1-0000000120",
      "deviceSeq": 120,
      "type": "CREATE_SALE",
      "clientCreatedAt": "2026-12-22T11:40:00.000Z",
      "payload": { "paymentMethod": "CASH", "amountPaidMinor": 3400, "items": [{ "productId": "p1", "inputUnit": "pcs", "inputQuantity": "1" }] }
    },
    {
      "commandId": "dev_counter1-0000000121",
      "deviceSeq": 121,
      "type": "CREATE_SALE",
      "clientCreatedAt": "2026-12-22T11:41:00.000Z",
      "payload": { "paymentMethod": "CASH", "amountPaidMinor": 6800, "items": [{ "productId": "p1", "inputUnit": "pcs", "inputQuantity": "2" }] }
    },
    {
      "commandId": "dev_counter1-0000000122",
      "deviceSeq": 122,
      "type": "CREATE_SALE",
      "clientCreatedAt": "2026-12-22T11:42:00.000Z",
      "payload": { "paymentMethod": "CASH", "amountPaidMinor": 10000, "items": [{ "productId": "p2", "inputUnit": "pcs", "inputQuantity": "5" }] }
    },
    {
      "commandId": "dev_counter1-0000000123",
      "deviceSeq": 123,
      "type": "CREATE_SALE",
      "clientCreatedAt": "2026-12-22T11:43:00.000Z",
      "payload": { "paymentMethod": "CASH", "amountPaidMinor": 0, "items": [{ "productId": "p-unknown", "inputUnit": "pcs", "inputQuantity": "0" }] }
    }
  ]
}
```
Response `200 OK`:
```json
{
  "results": [
    { "commandId": "dev_counter1-0000000120", "status": "APPLIED", "result": { "saleId": "s-901", "receiptNumber": "MAIN-000143", "totalAmountMinor": 3400 } },
    { "commandId": "dev_counter1-0000000121", "status": "DUPLICATE", "result": { "saleId": "s-899", "receiptNumber": "MAIN-000141", "totalAmountMinor": 6800 } },
    {
      "commandId": "dev_counter1-0000000122",
      "status": "CONFLICT",
      "conflict": {
        "code": "INSUFFICIENT_STOCK",
        "message": "Only 2.0000 sellable units remain for p2 (requested 5.0000).",
        "expected": { "productId": "p2", "requestedQty": "5.0000", "expectedAvailableMin": "5.0000" },
        "actual": { "productId": "p2", "availableSellableQty": "2.0000", "expiredExcludedQty": "1.0000", "balanceVersion": 19 },
        "suggestedResolutions": ["ADJUST_QTY", "PARTIAL", "VOID", "OVERRIDE"]
      }
    },
    {
      "commandId": "dev_counter1-0000000123",
      "status": "REJECTED",
      "error": { "code": "VALIDATION_ERROR", "message": "inputQuantity must be > 0 and product must exist." }
    }
  ],
  "syncCursor": "eyJ0IjoiMjAyNi0xMi0yMlQxMjo0NTowMC4wMDBaIiwiaWQiOiIuLi4ifQ=="
}
```
