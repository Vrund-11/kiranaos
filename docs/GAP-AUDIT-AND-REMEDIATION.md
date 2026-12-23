# KiranaOS — Functional, UI, API & Logic Gap Audit

> **Status:** Spec Only — awaiting approval before implementation.
> **Scope:** Full audit of `apps/api`, `apps/web`, `apps/worker`, `packages/contracts`, `packages/config`, `e2e`, and `docs`.

---

## Summary Counts

- **P0 (Broken / Blocking):** 6
- **P1 (Missing Operational CRUD / Logic / Wiring):** 15
- **P2 (Polish / Contract Drift):** 6

---

## P0 — Broken / Blocking

### K-P0-1: Supplier CRUD Missing in UI + `MANAGER` Blocked by API (`403`)
- **Where:**
  - `apps/web/src/pages/PurchasesPage.tsx:253-259, 397-412` (`New Purchase Order` button disables forever if `suppliers.length === 0`; zero UI to create or edit suppliers anywhere in app)
  - `apps/web/src/lib/api.ts:201` (only `listSuppliers()` defined)
  - `apps/api/src/modules/catalog/routes.ts:206, 228, 707` (`POST /suppliers`, `PATCH /suppliers/:id`, `POST /products/:id/suppliers` require `['OWNER']`, blocking `MANAGER` despite `API-CONTRACT.md:90,97` & `PRD.md:26`)
- **Implementation Plan:**
  1. Allow `['OWNER', 'MANAGER']` on `POST /suppliers`, `PATCH /suppliers/:supplierId`, and `POST /products/:productId/suppliers`.
  2. Add `createSupplier`, `updateSupplier`, `linkProductSupplier` in `apps/web/src/lib/api.ts`.
  3. Build full **Suppliers** tab/drawer in `PurchasesPage.tsx` (Create / Edit / Active toggle + quick "+ Add Supplier" inline inside `New Purchase Order` modal) for `OWNER` and `MANAGER`.

### K-P0-2: Cashier Blocked from Resolving Own Offline Sync Conflicts (API + UI)
- **Where:**
  - `apps/api/src/modules/sync/routes.ts:649-710, 714, 738`
  - `apps/web/src/components/ConflictDrawer.tsx:31-37, 227-266`
- **Root Cause:** `POST /sync/conflicts/:commandId/resolve` enforces `['OWNER', 'MANAGER']`, blocking `CASHIER` from `ADJUST_QTY`, `PARTIAL`, and `VOID` on their own queued offline sales (`docs/OFFLINE-SYNC-AND-LEDGER.md:208-213`). UI locks all resolution actions behind `canOverride = hasRole('OWNER', 'MANAGER')`. `GET /sync/conflicts` also omits actor/device scoping for cashiers.
- **Implementation Plan:**
  1. Allow `CASHIER` on `POST /sync/conflicts/:commandId/resolve` for `ADJUST_QTY`, `PARTIAL`, and `VOID` on commands they authored (`actorUserId === auth.userId`), keeping `OVERRIDE` restricted to `OWNER`/`MANAGER` + requiring reason.
  2. Filter `GET /sync/conflicts` for `CASHIER` to own commands unless `OWNER`/`MANAGER`.
  3. Update `ConflictDrawer.tsx` so `CASHIER` sees Retry, Adjust Qty (per-line), Partial, and Discard/Void, while only Negative-Stock/Limit `OVERRIDE` is gated to `OWNER`/`MANAGER`.

### K-P0-3: Staff Invite Acceptance Completely Unreachable in UI + Revoke/Role-Edit Missing
- **Where:**
  - `apps/api/src/modules/auth/routes.ts:595` (`POST /auth/invitations/accept`)
  - `apps/api/src/modules/stores/routes.ts:328-341`
  - `apps/web/src/pages/StoresPage.tsx:123-128, 318-378`
  - `apps/web/src/main.tsx`
- **Root Cause:** `StoresPage.tsx` discards returned `inviteToken` (and no email is dispatched by `POST /staff/invites`), `apps/web` has no `/accept-invite` route, and `PATCH /api/v1/staff/:membershipId` (`UpdateStaffMembershipSchema` at `packages/contracts/src/schemas.ts:181-185`) is unimplemented in API and UI.
- **Implementation Plan:**
  1. Display/copy invite link (`${window.location.origin}/accept-invite?token=...`) in `StoresPage.tsx` on invite create + list pending invites + emit `staff.invited` notification outbox event.
  2. Add `/accept-invite` page (`AcceptInvitePage.tsx`) in `apps/web/src/main.tsx`.
  3. Implement `PATCH /api/v1/staff/:membershipId` (role/storeIds/status update + revoke) and wire Edit/Revoke actions in `StoresPage.tsx`.

### K-P0-4: Customer Creation Fails with `403` Default Trap for `MANAGER` & `CASHIER`
- **Where:** `apps/web/src/pages/CreditPage.tsx:20, 41, 142-153`, `apps/api/src/modules/catalog/routes.ts:841-852, 875-883`.
- **Root Cause:** `CreditPage.tsx` initializes `custLimitRupees = '2000.00'` for all allowed roles, while API throws `403 Only OWNER can set customer creditLimitMinor` for any non-zero limit — blocking both `MANAGER` (contradicting `API-CONTRACT.md:127`) and default `CASHIER` customer creation.
- **Implementation Plan:**
  1. Allow `['OWNER', 'MANAGER']` to set/update `creditLimitMinor` (`0` default for `CASHIER`).
  2. In `CreditPage.tsx` and inline customer creation, default `creditLimitRupees` to `'0.00'` for `CASHIER` and hide/disable limit editing unless `OWNER`/`MANAGER`.

### K-P0-5: `PLATFORM_ADMIN` Lands on Broken Org Pages (`403` / Empty)
- **Where:** `apps/web/src/lib/auth.tsx:45`, `apps/web/src/components/AppShell.tsx:77`, `apps/web/src/pages/StoresPage.tsx:48`, `apps/api/src/modules/`.
- **Root Cause:** `PLATFORM_ADMIN` has no `/api/v1/admin/*` endpoints or `/admin/organisations` screen (`API-CONTRACT.md:72-76`, `SCREENS-AND-FLOWS.md:32`) and hits `403` on `/stores` (`/staff`).
- **Implementation Plan:**
  1. Implement `GET/POST/PATCH /api/v1/admin/organisations` (plus optional bootstrap owner + org switcher / inspection) and `GET/POST /api/v1/admin/dlq`.
  2. Build `/admin/organisations` page and route `PLATFORM_ADMIN` there on login (`AppShell` filtering org-only nav cleanly when no store/org is active).

### K-P0-6: Offline Sync Auto-Flush Infinite Retry Loop While Online
- **Where:** `apps/web/src/lib/sync-engine.tsx:292-308, 328-335`.
- **Root Cause:** `useEffect` watches `commands` directly; failed non-network retries set status back to `LOCAL_QUEUED` -> `refreshCommands()` produces a new array reference -> `useEffect` immediately fires `syncNow()` continuously.
- **Implementation Plan:** Add exponential backoff (`nextRetryAt` / attempt count threshold) and track failure state outside immediate `commands` dependency loop.

---

## P1 — Missing Operational CRUD & Workflow Gaps

1. **Categories CRUD + `MANAGER` Product/Unit Permissions (`ProductsPage.tsx`, `catalog/routes.ts:80, 119, 487, 540, 631, 677, 707`):**
   - Add Create/Edit Category modal in `ProductsPage.tsx` (`OWNER`/`MANAGER`).
   - Grant `MANAGER` `POST /products`, unit conversions (`POST`/`DELETE`), and product-supplier linking per `API-CONTRACT.md:88-97`; unlock `Add Product` & `Edit` button (`canEdit = hasRole('OWNER', 'MANAGER')`) in `ProductsPage.tsx:45`, keeping `salePriceMinor` / price fields gated cleanly if owner-only policy applies.
   - Build Unit Conversions editor (`pack -> pcs`, barcodes, `isDefaultPurchase`, `isDefaultSale`) and Product-Supplier linking drawer on `ProductsPage.tsx`.
2. **Purchase Order `DRAFT` -> `ORDERED` / Edit / Cancel + Direct Receive (`PurchasesPage.tsx`, `purchases/routes.ts:781`):**
   - Add `PATCH /purchases/:id` / `POST /purchases/:id/submit` (`DRAFT` -> `ORDERED`), wire existing `POST /purchases/:id/cancel` in UI, add direct receive (`purchase_order_id = null`), add unit conversion selector on PO lines (`purchases/routes.ts` vs `PurchasesPage.tsx:441-475` hardcoding `baseUnit`), and poll `GET /files/:fileId` to display uploaded invoice OCR draft/status.
3. **Inline Customer Create in POS (`PosPage.tsx:959-984`):**
   - Add inline `+ New Customer` modal directly inside `PosPage` `CREDIT`/`SPLIT` checkout selector so cashiers never lose cart flow.
4. **`/sales` History Screen, Search & Receipt Reprint (`main.tsx`, `AppShell.tsx`, `PosPage.tsx`):**
   - Implement `/sales` page (`OWNER`, `MANAGER`, `CASHIER`, `ACCOUNTANT`) with date/payment/status filters, cursor pagination, printable/reprintable Receipt Modal (`local_receipts` + synced sales), and Void button (`OWNER`/`MANAGER`).
5. **Customer Edit UI & Credit Limit Adjustment (`CreditPage.tsx`, `catalog/routes.ts:868`):**
   - Wire `PATCH /api/v1/customers/:customerId` (edit name, phone, credit limit, active) in `CreditPage.tsx`.
6. **Customer Returns / Partial Refunds & Supplier Payments (`sales`, `purchases`):**
   - Add partial item return/refund (`POST /sales/:saleId/returns` creating positive ledger `RETURN` movements + refund payment/credit reversal) and supplier payment ledger entries on `PurchasesPage` for `OWNER`/`MANAGER`/`ACCOUNTANT`.
7. **POS Line Discounts, Manager Override & Missing Keyboard Shortcuts (`PosPage.tsx:473-492`, `sales/routes.ts:62-91`):**
   - Expose per-line discount (`OWNER`/`MANAGER` or configurable) + Manager Override reason prompt (expired batch / credit limit override) and implement `F4`, `F8`, `Esc`, `Alt+D` shortcuts.
8. **Inventory Adjustment Batch Picker & Physical Count Mode (`InventoryPage.tsx:651-717`):**
   - Expose optional `batchId` selector (critical for `EXPIRY_WRITEOFF` of specific expiring batch) and Physical Count (`countedQuantity`) input supported by `inventory/routes.ts` + `stock-tx.ts`.
9. **Stock Transfers Multi-Item, Partial Receive & Cancel (`InventoryPage.tsx:253-271, 719-820`, `inventory/routes.ts:1409`):**
   - Support multi-item line builder when creating transfers, display `tr.items` breakdown inside transfer cards, wire `POST /stock-transfers/:id/cancel` on `DRAFT`, and allow entering per-line `quantityReceived` on partial receive.
10. **Offline Sync Multi-Line Conflict Editor + Offline Credit/Adjustments + Local Receipt Vault (`ConflictDrawer.tsx`, `sync-engine.tsx`, `CreditPage.tsx`, `InventoryPage.tsx`):**
    - Support adjusting quantity per conflicting line item (not single scalar), allow `ADJUST_QTY` / `PARTIAL` on `CREDIT_LIMIT_EXCEEDED`, wire `enqueueCreditPayment` & `enqueueStockAdjustment` when offline instead of disabling buttons, and add a "Saved Offline Receipts" drawer backed by `offline-db.ts` `local_receipts`.
11. **`/dashboard` Landing Workspace (`main.tsx`, `auth.tsx:54`, `SCREENS-AND-FLOWS.md:13-14`):**
    - Build `/dashboard` for `OWNER`/`MANAGER` (today's sales, pending offline/conflict count, low-stock & expiring batch alerts, quick links to POS/Purchases/Reports).
12. **Wire All 4 Existing Backend Report Endpoints (`ReportsPage.tsx`, `reports/routes.ts:173, 333, 389, 557`):**
    - Add UI tabs/cards for `GET /reports/inventory`, `GET /reports/suppliers`, `GET /reports/credit-aging`, and `GET /reports/reorder-hints` + multi-store `"All Stores"` aggregation toggle.
13. **Organisation Settings & Store Edit (`StoresPage.tsx:244-298`, `API-CONTRACT.md:77-78`):**
    - Implement `GET /api/v1/organisation` + `PATCH /api/v1/organisation` (`name`, `taxMode`, `timezone`) and add Store Edit modal (`name`, `address`, `active`, `allowNegativeStock`) in `StoresPage.tsx`.
14. **Self-Serve Registration (`LoginPage.tsx`, `auth/routes.ts:138`):**
    - Expose `POST /api/v1/auth/register` on `/register` (matching existing API route) with `"Create Shop Account"` link from `/login`.
15. **Inventory Pagination & Inactive SKU Inspection (`InventoryPage.tsx:95`):**
    - Add product search/active filter toggle + cursor `"Load more"` pagination on balances, ledger, transfers, and alerts.

---

## P2 — Polish & Contract Mismatches

1. Fix `PurchasesPage.tsx:64-95` (`supplierId` in `useCallback` deps) and `CreditPage.tsx:45-78` (`selectedId` in `useCallback` deps) double/redundant API fetches.
2. Include `baseUnit` in `GET /inventory/balances` (`inventory/routes.ts:632-642`) so `InventoryPage.tsx:537` prints quantity units properly.
3. Replace invalid notification enum `'INFO'` with valid `NOTIFICATION_TYPE_ENUM` value in `apps/worker/src/handlers/exports.ts:444`.
4. Auto-poll BullMQ CSV export job status in `ReportsPage.tsx:100-142` until `COMPLETED`/`FAILED`.
5. Add unread notifications count badge on `AppShell.tsx:136-142` bell icon.
6. Retake `docs/images/*.png` and add Supplier/Sales screenshots to `README.md` once features ship.
