import { sql } from 'drizzle-orm';
import {
  bigint,
  check,
  date,
  foreignKey,
  index,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { products } from './catalogue.js';
import { organisations, stores, users } from './tenancy.js';

export const productBatches = pgTable(
  'product_batches',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    productId: uuid('product_id').notNull(),
    batchNumber: varchar('batch_number', { length: 64 }).notNull(),
    quantity: numeric('quantity', { precision: 18, scale: 4 }).notNull(),
    unitCostMinor: bigint('unit_cost_minor', { mode: 'number' }).notNull(),
    expiresAt: date('expires_at'),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    sourceReceiptItemId: uuid('source_receipt_item_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('product_batches_org_store_prod_id_uq').on(
      t.organisationId,
      t.storeId,
      t.productId,
      t.id,
    ),
    unique('product_batches_store_prod_batch_uq').on(t.storeId, t.productId, t.batchNumber),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'product_batches_org_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'product_batches_org_product_fk',
    }),
    check('product_batches_qty_chk', sql`quantity >= 0`),
    check('product_batches_cost_chk', sql`unit_cost_minor >= 0`),
  ],
);

export const stockBalances = pgTable(
  'stock_balances',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    productId: uuid('product_id').notNull(),
    quantityOnHand: numeric('quantity_on_hand', { precision: 18, scale: 4 })
      .notNull()
      .default('0'),
    quantityReserved: numeric('quantity_reserved', { precision: 18, scale: 4 })
      .notNull()
      .default('0'),
    version: bigint('version', { mode: 'number' }).notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('stock_balances_store_product_uq').on(t.storeId, t.productId),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'stock_balances_org_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'stock_balances_org_product_fk',
    }),
    check('stock_balances_reserved_chk', sql`quantity_reserved >= 0`),
    index('stock_balances_org_store_updated_idx').on(
      t.organisationId,
      t.storeId,
      t.updatedAt,
      t.id,
    ),
  ],
);

export const inventoryLedger = pgTable(
  'inventory_ledger',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    productId: uuid('product_id').notNull(),
    batchId: uuid('batch_id').references(() => productBatches.id),
    eventType: varchar('event_type', { length: 32 }).notNull(),
    quantityDelta: numeric('quantity_delta', { precision: 18, scale: 4 }).notNull(),
    unitCostMinor: bigint('unit_cost_minor', { mode: 'number' }),
    referenceType: varchar('reference_type', { length: 32 }).notNull(),
    referenceId: uuid('reference_id').notNull(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id),
    commandId: varchar('command_id', { length: 64 }),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'inventory_ledger_org_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'inventory_ledger_org_product_fk',
    }),
    check('inventory_ledger_delta_chk', sql`quantity_delta <> 0`),
    index('inventory_ledger_store_prod_created_idx').on(
      t.storeId,
      t.productId,
      t.createdAt,
      t.id,
    ),
  ],
);

export const stockAdjustments = pgTable(
  'stock_adjustments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    reasonCode: varchar('reason_code', { length: 32 }).notNull(),
    notes: text('notes'),
    status: varchar('status', { length: 16 }).notNull().default('COMMITTED'),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id),
    approvedBy: uuid('approved_by').references(() => users.id),
    commandId: varchar('command_id', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('stock_adjustments_org_id_uq').on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'stock_adjustments_org_store_fk',
    }),
  ],
);

export const stockAdjustmentItems = pgTable(
  'stock_adjustment_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    adjustmentId: uuid('adjustment_id').notNull(),
    productId: uuid('product_id').notNull(),
    batchId: uuid('batch_id').references(() => productBatches.id),
    quantityDelta: numeric('quantity_delta', { precision: 18, scale: 4 }).notNull(),
    countedQuantity: numeric('counted_quantity', { precision: 18, scale: 4 }),
    unitCostMinor: bigint('unit_cost_minor', { mode: 'number' }),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.adjustmentId],
      foreignColumns: [stockAdjustments.organisationId, stockAdjustments.id],
      name: 'stock_adjustment_items_org_adj_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'stock_adjustment_items_org_product_fk',
    }),
    check('stock_adjustment_items_delta_chk', sql`quantity_delta <> 0`),
  ],
);

export const stockTransfers = pgTable(
  'stock_transfers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    transferNumber: varchar('transfer_number', { length: 32 }).notNull(),
    fromStoreId: uuid('from_store_id').notNull(),
    toStoreId: uuid('to_store_id').notNull(),
    status: varchar('status', { length: 24 }).notNull().default('DRAFT'),
    notes: text('notes'),
    requestedBy: uuid('requested_by')
      .notNull()
      .references(() => users.id),
    dispatchedBy: uuid('dispatched_by').references(() => users.id),
    receivedBy: uuid('received_by').references(() => users.id),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
    receivedAt: timestamp('received_at', { withTimezone: true }),
    commandId: varchar('command_id', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('stock_transfers_org_id_uq').on(t.organisationId, t.id),
    unique('stock_transfers_org_number_uq').on(t.organisationId, t.transferNumber),
    foreignKey({
      columns: [t.organisationId, t.fromStoreId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'stock_transfers_org_from_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.toStoreId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'stock_transfers_org_to_store_fk',
    }),
    check('stock_transfers_diff_stores_chk', sql`from_store_id <> to_store_id`),
  ],
);

export const stockTransferItems = pgTable(
  'stock_transfer_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    transferId: uuid('transfer_id').notNull(),
    productId: uuid('product_id').notNull(),
    sourceBatchId: uuid('source_batch_id').references(() => productBatches.id),
    destBatchId: uuid('dest_batch_id').references(() => productBatches.id),
    quantityRequested: numeric('quantity_requested', { precision: 18, scale: 4 }).notNull(),
    quantityDispatched: numeric('quantity_dispatched', { precision: 18, scale: 4 })
      .notNull()
      .default('0'),
    quantityReceived: numeric('quantity_received', { precision: 18, scale: 4 })
      .notNull()
      .default('0'),
    unitCostMinor: bigint('unit_cost_minor', { mode: 'number' }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.transferId],
      foreignColumns: [stockTransfers.organisationId, stockTransfers.id],
      name: 'stock_transfer_items_org_transfer_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'stock_transfer_items_org_product_fk',
    }),
    check('stock_transfer_items_req_chk', sql`quantity_requested > 0`),
    check('stock_transfer_items_disp_chk', sql`quantity_dispatched >= 0`),
    check('stock_transfer_items_recv_chk', sql`quantity_received >= 0`),
    check('stock_transfer_items_recv_le_disp_chk', sql`quantity_received <= quantity_dispatched`),
    check('stock_transfer_items_cost_chk', sql`unit_cost_minor >= 0`),
  ],
);
