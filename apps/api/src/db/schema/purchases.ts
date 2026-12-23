import { sql } from 'drizzle-orm';
import {
  bigint,
  char,
  check,
  foreignKey,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { products, suppliers } from './catalogue.js';
import { productBatches } from './inventory.js';
import { organisations, stores, users } from './tenancy.js';

export const uploadedFiles = pgTable(
  'uploaded_files',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    uploadedBy: uuid('uploaded_by')
      .notNull()
      .references(() => users.id),
    purpose: varchar('purpose', { length: 32 }).notNull(),
    objectKey: varchar('object_key', { length: 255 }).notNull().unique(),
    mimeType: varchar('mime_type', { length: 80 }).notNull(),
    sizeBytes: bigint('size_bytes', { mode: 'number' }).notNull(),
    sha256: char('sha256', { length: 64 }).notNull(),
    ocrStatus: varchar('ocr_status', { length: 20 }).notNull().default('NOT_REQUESTED'),
    ocrDraftJson: jsonb('ocr_draft_json'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('uploaded_files_org_id_uq').on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'uploaded_files_org_store_fk',
    }),
    check('uploaded_files_size_chk', sql`size_bytes > 0 AND size_bytes <= 10485760`),
  ],
);

export const purchaseOrders = pgTable(
  'purchase_orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    supplierId: uuid('supplier_id').notNull(),
    poNumber: varchar('po_number', { length: 32 }).notNull(),
    status: varchar('status', { length: 24 }).notNull().default('DRAFT'),
    currency: char('currency', { length: 3 }).notNull().default('INR'),
    expectedTotalMinor: bigint('expected_total_minor', { mode: 'number' }).notNull().default(0),
    notes: text('notes'),
    createdBy: uuid('created_by')
      .notNull()
      .references(() => users.id),
    orderedAt: timestamp('ordered_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('purchase_orders_org_id_uq').on(t.organisationId, t.id),
    unique('purchase_orders_org_po_number_uq').on(t.organisationId, t.poNumber),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'purchase_orders_org_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.supplierId],
      foreignColumns: [suppliers.organisationId, suppliers.id],
      name: 'purchase_orders_org_supplier_fk',
    }),
  ],
);

export const purchaseOrderItems = pgTable(
  'purchase_order_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    purchaseOrderId: uuid('purchase_order_id').notNull(),
    productId: uuid('product_id').notNull(),
    inputUnit: varchar('input_unit', { length: 16 }).notNull(),
    inputQuantity: numeric('input_quantity', { precision: 18, scale: 4 }).notNull(),
    orderedQtyBase: numeric('ordered_qty_base', { precision: 18, scale: 4 }).notNull(),
    receivedQtyBase: numeric('received_qty_base', { precision: 18, scale: 4 })
      .notNull()
      .default('0'),
    unitCostMinor: bigint('unit_cost_minor', { mode: 'number' }).notNull(),
    taxRateBps: integer('tax_rate_bps').notNull().default(0),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.purchaseOrderId],
      foreignColumns: [purchaseOrders.organisationId, purchaseOrders.id],
      name: 'purchase_order_items_org_po_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'purchase_order_items_org_product_fk',
    }),
    check('po_items_input_qty_chk', sql`input_quantity > 0`),
    check('po_items_ordered_qty_chk', sql`ordered_qty_base > 0`),
    check('po_items_received_qty_chk', sql`received_qty_base >= 0`),
    check('po_items_received_le_ordered_chk', sql`received_qty_base <= ordered_qty_base`),
    check('po_items_unit_cost_chk', sql`unit_cost_minor >= 0`),
  ],
);

export const purchaseReceipts = pgTable(
  'purchase_receipts',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    supplierId: uuid('supplier_id').notNull(),
    purchaseOrderId: uuid('purchase_order_id'),
    invoiceNumber: varchar('invoice_number', { length: 64 }),
    invoiceFileId: uuid('invoice_file_id'),
    status: varchar('status', { length: 16 }).notNull().default('RECEIVED'),
    currency: char('currency', { length: 3 }).notNull().default('INR'),
    subtotalMinor: bigint('subtotal_minor', { mode: 'number' }).notNull(),
    taxMinor: bigint('tax_minor', { mode: 'number' }).notNull(),
    totalAmountMinor: bigint('total_amount_minor', { mode: 'number' }).notNull(),
    receivedBy: uuid('received_by')
      .notNull()
      .references(() => users.id),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('purchase_receipts_org_id_uq').on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'purchase_receipts_org_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.supplierId],
      foreignColumns: [suppliers.organisationId, suppliers.id],
      name: 'purchase_receipts_org_supplier_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.purchaseOrderId],
      foreignColumns: [purchaseOrders.organisationId, purchaseOrders.id],
      name: 'purchase_receipts_org_po_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.invoiceFileId],
      foreignColumns: [uploadedFiles.organisationId, uploadedFiles.id],
      name: 'purchase_receipts_org_file_fk',
    }),
  ],
);

export const purchaseItems = pgTable(
  'purchase_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    receiptId: uuid('receipt_id').notNull(),
    productId: uuid('product_id').notNull(),
    batchId: uuid('batch_id')
      .notNull()
      .references(() => productBatches.id),
    inputUnit: varchar('input_unit', { length: 16 }).notNull(),
    inputQuantity: numeric('input_quantity', { precision: 18, scale: 4 }).notNull(),
    quantity: numeric('quantity', { precision: 18, scale: 4 }).notNull(),
    unitCostMinor: bigint('unit_cost_minor', { mode: 'number' }).notNull(),
    taxRateBps: integer('tax_rate_bps').notNull().default(0),
    taxMinor: bigint('tax_minor', { mode: 'number' }).notNull().default(0),
    lineTotalMinor: bigint('line_total_minor', { mode: 'number' }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.receiptId],
      foreignColumns: [purchaseReceipts.organisationId, purchaseReceipts.id],
      name: 'purchase_items_org_receipt_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'purchase_items_org_product_fk',
    }),
    check('purchase_items_qty_chk', sql`quantity > 0`),
    check('purchase_items_unit_cost_chk', sql`unit_cost_minor >= 0`),
  ],
);

export const supplierPayments = pgTable(
  'supplier_payments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    supplierId: uuid('supplier_id').notNull(),
    purchaseOrderId: uuid('purchase_order_id'),
    purchaseReceiptId: uuid('purchase_receipt_id'),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    method: varchar('method', { length: 24 }).notNull(),
    referenceNote: varchar('reference_note', { length: 120 }),
    paidBy: uuid('paid_by')
      .notNull()
      .references(() => users.id),
    paidAt: timestamp('paid_at', { withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'supplier_payments_org_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.supplierId],
      foreignColumns: [suppliers.organisationId, suppliers.id],
      name: 'supplier_payments_org_supplier_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.purchaseOrderId],
      foreignColumns: [purchaseOrders.organisationId, purchaseOrders.id],
      name: 'supplier_payments_org_po_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.purchaseReceiptId],
      foreignColumns: [purchaseReceipts.organisationId, purchaseReceipts.id],
      name: 'supplier_payments_org_receipt_fk',
    }),
    check('supplier_payments_amount_chk', sql`amount_minor > 0`),
  ],
);
