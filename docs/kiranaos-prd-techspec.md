# KiranaOS — Product Requirements and Technical Specification

## 1. Product summary

KiranaOS is a lightweight operating system for small shops. It manages products, suppliers, stock, purchases, sales, customer credit, expiry dates and simple delivery workflows.

The most important design goal is reliability: a shopkeeper must never lose a sale or see impossible stock because two devices updated the inventory at the same time.

## 2. Problem

Many small shops manage stock and credit with notebooks or scattered messages. They do not know which products are running low, which stock is expiring or how much money is tied up in inventory.

## 3. Goals

- Make daily inventory entry fast.
- Keep stock quantities correct under concurrent updates.
- Support multiple branches under one owner.
- Work temporarily offline and synchronise later.
- Provide low-stock and expiry alerts.
- Show simple, understandable business reports.
- Keep the system usable without paid integrations.

## 4. Roles

| Role | Responsibilities |
|---|---|
| Owner | Manage stores, products, reports and staff |
| Manager | Manage purchases, sales and stock adjustments |
| Cashier | Create sales and view permitted products |
| Inventory clerk | Receive stock, count stock and record adjustments |
| Accountant | View credit ledger and financial exports |
| Platform admin | Manage organisations and support issues |

## 5. Core workflows

### Purchase receipt

1. Manager selects supplier and store.
2. Products and quantities are entered.
3. The system validates product and unit conversions.
4. A purchase transaction is committed.
5. Stock ledger entries are created.
6. Current stock is updated atomically.

### Sale

1. Cashier scans or searches a product.
2. System checks available stock.
3. Sale is created in a transaction.
4. Stock is decremented.
5. Credit ledger is updated if the customer pays later.
6. Receipt is generated locally.

### Offline sync

1. PWA stores a command in IndexedDB.
2. The command receives a client-generated ID.
3. When online, the sync worker sends commands in order.
4. The server deduplicates by command ID.
5. Conflicts return a clear resolution object.
6. The client updates its local projection.

Never silently overwrite a stock conflict.

## 6. Functional requirements

### Organisation and stores

- Create an organisation and one or more stores.
- Invite staff with role and store scope.
- Configure currency, tax display and business hours.

### Products

- Product name, SKU, barcode and category.
- Unit of measure and conversion rules.
- Cost price and selling price.
- Supplier relationships.
- Minimum stock threshold.
- Expiry tracking for batch-managed products.

### Purchases and stock

- Record purchase orders and receipts.
- Receive partial quantities.
- Track batches and expiry.
- Record stock adjustments with reason.
- Transfer stock between stores.
- View stock ledger.

### Sales and customer credit

- Create a sale from the cashier screen.
- Support cash, credit and mock digital payment statuses.
- Create a customer ledger.
- Record partial repayments.
- Restrict credit actions by role.

### Reports

- Daily sales.
- Fast-moving and slow-moving products.
- Low-stock list.
- Expiring stock.
- Supplier purchase history.
- Outstanding customer credit.
- Store comparison for owners.

## 7. Data model

### organisations

```text
id, name, slug, currency, timezone, status, created_at, updated_at
```

### stores

```text
id, organisation_id, name, address, timezone, active, created_at, updated_at
```

### users and memberships

```text
users: id, email, password_hash, full_name, status, created_at, updated_at
memberships: id, organisation_id, user_id, role, store_id, status, created_at
```

### products

```text
id, organisation_id, name, sku, barcode, category_id,
base_unit, reorder_level, selling_price, active, created_at, updated_at
```

Unique constraints should be scoped to the organisation:

```text
(organisation_id, sku)
(organisation_id, barcode)
```

### product_batches

```text
id, store_id, product_id, batch_number, quantity,
unit_cost, expires_at, received_at, created_at, updated_at
```

### inventory_ledger

```text
id, store_id, product_id, batch_id, event_type,
quantity_delta, reference_type, reference_id, actor_id,
command_id, created_at
```

The ledger is append-only. Stock balance can be calculated from the ledger or maintained as a projection with reconciliation.

### stock_balances

```text
id, store_id, product_id, quantity_on_hand, quantity_reserved,
version, updated_at
```

Use optimistic locking on `version` for concurrent updates.

### suppliers

```text
id, organisation_id, name, phone, address, active, created_at, updated_at
```

### purchase_receipts and purchase_items

```text
purchase_receipts: id, store_id, supplier_id, status, total_amount, received_at
purchase_items: id, receipt_id, product_id, batch_id, quantity, unit_cost
```

### sales and sale_items

```text
sales: id, store_id, cashier_id, customer_id, payment_status, total_amount, created_at
sale_items: id, sale_id, product_id, batch_id, quantity, unit_price
```

### customers and credit_entries

```text
customers: id, organisation_id, name, phone, credit_limit, active
credit_entries: id, customer_id, sale_id, type, amount, balance_after, created_at
```

### sync_commands

```text
id, organisation_id, device_id, command_id, command_type,
payload_json, status, conflict_json, received_at, applied_at
```

Unique constraint: `(organisation_id, command_id)`.

## 8. API design

```text
POST /auth/login
GET  /stores
GET  /products?search=&cursor=
POST /products
PATCH /products/:productId
```

```text
POST /purchases
POST /purchases/:purchaseId/receive
POST /sales
GET  /sales?storeId=&from=&to=&cursor=
POST /stock-adjustments
POST /stock-transfers
```

```text
GET  /inventory/:productId
GET  /inventory/low-stock
GET  /inventory/expiring
GET  /customers/:customerId/ledger
POST /customers/:customerId/payments
```

```text
POST /sync/commands
GET  /sync/changes?cursor=
GET  /reports/sales
GET  /reports/inventory
```

API rules:

- Sale and purchase commands require idempotency keys.
- All stock mutations happen in a database transaction.
- A sale cannot reduce stock below the allowed policy.
- Use a cursor for large sales and ledger lists.
- Do not trust client-calculated totals; calculate totals on the server.

## 9. Offline and conflict strategy

The client stores commands, not arbitrary final stock values. For example:

```json
{
  "commandId": "device-a-0000123",
  "type": "CREATE_SALE",
  "storeId": "store-1",
  "items": [{"productId": "p-1", "quantity": 2}]
}
```

Server outcomes:

- `APPLIED`: command committed.
- `DUPLICATE`: command was already applied; return original result.
- `CONFLICT`: stock or version conflict requires review.
- `REJECTED`: invalid command.

## 10. AI and analytics

Add AI only after inventory correctness works:

- Parse a photographed purchase invoice using local OCR.
- Suggest product categories.
- Generate a natural-language daily summary.
- Estimate reorder priority from recent sales.
- Answer questions over the shop's own reports.

The first forecasting model can be a moving average. Explain the result instead of presenting unsupported certainty.

## 11. Background jobs

| Queue | Job |
|---|---|
| inventory-alerts | low-stock and expiry notifications |
| invoice-processing | OCR and product matching |
| reports | daily and weekly aggregation |
| sync | process deferred commands |
| exports | generate CSV files |
| cleanup | remove temporary invoice images |

## 12. Scalability and reliability

### Portfolio validation targets

- 100 stores in seeded tenant data
- 1,000,000 inventory-ledger entries
- 500 concurrent sale requests
- 100 simultaneous requests for the same product
- zero duplicate command application
- no negative stock unless explicitly allowed
- p95 product search below 300 ms
- daily report generated asynchronously

### Important race-condition tests

- Two cashiers sell the last item at the same time.
- The same offline command synchronises twice.
- A stock transfer and sale happen simultaneously.
- A manager adjusts stock while a sale is being committed.

Use transactions, row locks or optimistic version checks. Document why you chose one.

## 13. Testing plan

- Unit tests for price and tax calculation.
- Unit tests for FIFO/expiry batch selection.
- Integration tests for sale transaction and stock ledger.
- Concurrent sale test against one item.
- Offline sync duplicate and conflict tests.
- Permission tests across stores.
- End-to-end test for purchase → stock → sale → customer credit → report.
- Load test for product search and sale creation.

## 14. Implementation sequence

### Milestone 1

Authentication, organisation/store setup, product catalogue and staff permissions.

### Milestone 2

Purchases, batches, inventory ledger and stock balances.

### Milestone 3

Cashier sales, customer credit and transaction-safe stock deduction.

### Milestone 4

Offline command queue, sync endpoint and conflict UI.

### Milestone 5

Alerts, reports, invoice OCR and local AI summaries.

### Milestone 6

Load testing, reconciliation tools, documentation and demo recording.

## 15. Demo script

1. Owner creates two stores and staff accounts.
2. Manager receives stock from a supplier.
3. Cashier sells an item and generates a receipt.
4. Disable the network and create another sale.
5. Re-enable the network and show synchronisation.
6. Submit the same command twice and show idempotent handling.
7. Run two concurrent sales against the last item.
8. Show the conflict result and inventory ledger.
9. Open the low-stock and expiry dashboard.

