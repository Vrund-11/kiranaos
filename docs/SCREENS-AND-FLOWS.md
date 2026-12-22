# KiranaOS — Screens, Flows & Accessibility

> **Status:** UX & screen specification (frontend not yet implemented). Covers all 6 roles, keyboard/barcode-fast Cashier POS, offline/conflict UI, responsive states, and WCAG 2.1 AA requirements.

---

## 1. Navigation & Shell by Role

Persistent top bar displays: **Store switcher** (for multi-store/org roles), **Sync status badge** (`Online · Synced` / `Offline · N pending` / `Syncing…` / `M conflicts`), **Notification bell**, **User menu / Sign out**.

| Role | Primary Nav Items | Default Home Route |
|---|---|---|
| `OWNER` | Dashboard, POS, Products, Purchases, Inventory, Transfers, Customers/Credit, Reports, Reconciliation, Staff & Stores, Sync Conflicts | `/dashboard` |
| `MANAGER` | Dashboard, POS, Products, Purchases, Inventory, Transfers, Customers/Credit, Reports, Sync Conflicts | `/dashboard` |
| `CASHIER` | POS, My Sales, Customers (lookup), Sync Queue | `/pos` |
| `INVENTORY_CLERK` | Receive Stock, Inventory & Batches, Adjustments, Transfers, Low-Stock/Expiry | `/inventory` |
| `ACCOUNTANT` | Credit Ledger, Sales History, Purchases History, Reports & Exports, Reconciliation (read) | `/reports` |
| `PLATFORM_ADMIN` | Organisations, Support DLQ, System Health | `/admin/organisations` |

---

## 2. Screen Inventory & States

| Route | Screen | Key Actions | Loading / Empty / Error States |
|---|---|---|---|
| `/login` | Sign In | Email/password, inline validation | Disabled submit spinner; generic `401` message (no email enumeration); offline notice if no session |
| `/dashboard` | Owner/Manager Dashboard | Today sales KPIs, low-stock count, expiring ≤7d, pending conflicts, store comparison (`OWNER`) | KPI skeletons; zero-data onboarding checklist ("Add first product → Receive stock → Make sale"); retry card on API error |
| `/pos` | **Cashier POS** | Scan/search, cart qty/unit switch, customer credit, cash/credit/mock-digital/split, receipt print | Instant local snapshot fallback when offline; empty cart hint `"Scan barcode or press F2"`; inline stock/credit warning banner |
| `/sales` | Sales History | Filter by date/payment/store, receipt modal, Manager/Owner void with reason | Table skeleton; `"No sales in selected range"`; cursor "Load more" + retry |
| `/products` | Product Catalogue | Fuzzy search, barcode filter, create/edit product, unit conversions, supplier links, CSV import (post-MVP) | Skeleton rows; `"Add your first SKU"`; `409` inline duplicate SKU/barcode highlight |
| `/purchases` | Purchase Orders & Receipts | Create PO, partial receive form, batch/expiry entry, optional invoice upload (`OCR_ENABLED` draft preview) | Upload progress bar; `"No purchase orders yet"`; OCR skipped banner showing manual form cleanly |
| `/inventory` | Stock, Batches & Ledger | Product stock drawer, FEFO batch list (expired badges), ledger timeline, low-stock & expiring tabs | Tab skeleton; `"All stock healthy"`; red `EXPIRED` badge (text + icon, not color alone) |
| `/adjustments` | Stock Adjustments | Reason code (`DAMAGE`, `EXPIRY_WRITEOFF`, `SHRINKAGE`, `CYCLE_COUNT`, `CLEARANCE`), delta or physical count preview | Confirmation summary before commit; `409` insufficient stock inline error |
| `/transfers` | Inter-Store Transfers | Create `DRAFT`, Dispatch (source), Receive partial/full (dest), Cancel | Status pills (`DRAFT`/`DISPATCHED`/`RECEIVED`); empty CTA `"Create transfer"` |
| `/customers` | Customers & Credit Ledger | Search by phone/name, credit limit bar, ledger timeline, record partial repayment | Ledger skeleton; `"No credit entries"`; `409` credit limit banner |
| `/reports` | Reports & Exports | Daily sales, fast/slow movers, supplier history, credit aging, moving-average reorder hint, async CSV export | Chart/table skeletons; `"No activity yet"`; export job toast (`Queued → Ready → Download`) |
| `/reconciliation` | Audit Reconciliation | Run check, inspect drift rows (`balance`, `ledger`, `batch`), Owner audited repair modal | Running spinner; green `"0 drift detected"` card; repair requires typed reason |
| `/staff` & `/stores` | Stores & Staff | Create branch, toggle `allow_negative_stock` (typed warning modal), invite staff with store scope | Modal validation; revoke-session confirmation |
| `/sync-conflicts` | Conflict Drawer / Page | Side-by-side expected vs actual diff, resolution buttons | Empty `"No pending conflicts"`; conflict locked while submitting |
| `/admin/organisations` | Platform Orgs & DLQ | Suspend/activate org, inspect failed BullMQ job metadata, retry | Confirmation dialog for org suspension; zero PII in DLQ JSON |

---

## 3. Cashier POS Screen (Keyboard & Barcode-Scanner Fast)

### Layout (Desktop ≥1024px)
- **Left (60%):** Omni-search/barcode input (auto-focused on load & after sale) → quick-pick category chips → large touch-friendly product tiles showing `Name`, `SKU`, `Price`, `Est. Stock`, `Expiry flag`.
- **Right (40%):** Active cart table (`Item`, `Unit selector`, `Qty −/+`, `Line Total`, `Remove`), Customer picker (required for `CREDIT` / `SPLIT`), Payment selector (`CASH | CREDIT | DIGITAL_MOCK | SPLIT`), server-mirror live estimate (labeled `"Estimate — finalized by server"`), primary `Complete Sale` button.

### Keyboard Shortcuts & HID Barcode Scanner Rules
- **HID Scanner Detection:** Rapid keypress burst (`<50ms` inter-key interval ending in `Enter`) auto-matches exact `barcode` (or unit barcode) across online API or offline `catalog_snapshot`, adds `+1` in matched unit, clears input, plays optional subtle beep (mutable) + `aria-live` announcement (`"Added Amul Milk 500ml, qty 2"`).
- `F2` — focus search/barcode input
- `F4` — open customer picker
- `F8` — focus quantity of last cart line
- `F9` — cycle payment mode (`CASH` / `CREDIT` / `DIGITAL_MOCK` / `SPLIT`)
- `Ctrl+Enter` / `F12` — complete sale & open 80mm print receipt dialog
- `Esc` — close modal/drawer (never wipes non-empty cart without confirm!)
- `Alt+D` — discard cart (confirm dialog)

### Offline Receipt Behavior
- Offline sales save to `commands` + `local_receipts` immediately, display watermark `"OFFLINE RECEIPT — Pending Sync (<commandId>)"`, allow browser print (`@media print` 80mm receipt CSS), and print final `receiptNumber` once synced.

---

## 4. Offline Indicator, Pending Queue & Conflict Resolution Drawer

### Header Badge States (Always Visible)
| State | Visual (Icon + Color + Text) | Action on Click |
|---|---|---|
| Online & clear | Check icon · Green · `"Synced"` | Opens compact status popover (last sync time, "Sync now") |
| Offline with queue | Cloud-off icon · Amber · `"Offline · 3 pending"` | Opens Pending Queue drawer |
| Syncing | Spinner icon · Blue · `"Syncing 1/3…"` | Opens Pending Queue drawer |
| Conflicts present | Warning triangle · Red · `"2 conflicts — review"` | Opens **Conflict Resolution Drawer** |
| Rejected present | X-circle icon · Red · `"1 rejected — fix"` | Opens Queue drawer filtered to `REJECTED` |

### Conflict Resolution Drawer
Each conflict card shows:
1. Command metadata (`deviceId`, `commandId`, `clientCreatedAt`, product name, customer if credit).
2. Human message + **Expected vs Actual** table (e.g., `Requested: 5.0000`, `Sellable Now: 2.0000`, `Expired Excluded: 1.0000`).
3. Explicit action buttons (zero auto-resolve):
   - **Adjust Qty** — inline qty input capped at `availableSellableQty`.
   - **Sell Partial** — commits available qty now + records unfulfilled remainder note.
   - **Void** — cancels command with required reason note.
   - **Supervisor Override** — visible/enabled **only** for `MANAGER`/`OWNER` (disabled with tooltip for `CASHIER`; explains store negative-stock / credit-limit policy).

---

## 5. Primary End-to-End Flows

1. **Purchase → Receive → Sale:** `/purchases` (create PO) → Receive partial qty + batch/expiry → verify `/inventory` FEFO batch badge → `/pos` scan item → verify receipt & batch split → `/inventory` ledger shows `+qty` then `-qty`.
2. **Offline Sale → Conflict → Resolve:** DevTools Offline → `/pos` complete sale (`Offline · 1 pending`) → another device sells last unit online → DevTools Online → worker syncs → badge turns `1 conflict — review` → open drawer → click `Adjust Qty` or `Void` → ledger stays non-negative.
3. **Credit Sale → Partial Repayment:** `/pos` attach customer + `SPLIT` → receipt shows `amountCreditMinor` → `/customers` ledger shows `SALE_DEBIT` → click `Record Repayment` → `REPAYMENT` lowers `balance_after_minor`.
4. **Inter-Store Transfer:** `/transfers` create (`Main → Station`) → Dispatch (source stock drops) → switch store / Station clerk clicks Receive (partial allowed, variance flagged).

---

## 6. Responsive & Accessibility (WCAG 2.1 AA)

- **Breakpoints:** Desktop POS `≥1024px` (2-pane split); Tablet `768px–1023px` (2-pane compact / collapsible cart drawer); Mobile `360px–767px` (single column, sticky bottom checkout bar, card lists instead of wide tables).
- **Touch targets:** Minimum `44×44px` for POS qty/payment buttons and mobile actions.
- **Contrast:** ≥4.5:1 normal text, ≥3:1 large text/UI borders/icons (verify in Tailwind theme tokens).
- **Keyboard & Focus:** Every workflow completable without mouse; visible `2px` focus ring (`focus-visible:ring-2`); drawers trap focus and return focus to trigger on close.
- **Screen Readers:** Semantic `<main>`, `<nav>`, `<th scope>`, `<label for>` (never placeholder-only inputs); `aria-live="polite"` region announces barcode adds, sync results, and toast errors; status badges pair **color + icon + text** (never color alone).
- **Motion:** Respect `prefers-reduced-motion: reduce` (disable spinner bounce/transitions where appropriate).
- **Verification:** Planned `@axe-core/playwright` check on `/login`, `/pos`, `/inventory`, `/sync-conflicts` (see [TEST-PLAN.md](./TEST-PLAN.md)).
