import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  char,
  check,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { products } from './catalogue.js';
import { productBatches } from './inventory.js';
import { organisations, stores, users } from './tenancy.js';

export const customers = pgTable(
  'customers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    name: varchar('name', { length: 140 }).notNull(),
    phone: varchar('phone', { length: 24 }),
    address: text('address'),
    creditLimitMinor: bigint('credit_limit_minor', { mode: 'number' }).notNull().default(0),
    currentBalanceMinor: bigint('current_balance_minor', { mode: 'number' }).notNull().default(0),
    active: boolean('active').notNull().default(true),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('customers_org_id_uq').on(t.organisationId, t.id),
    check('customers_credit_limit_chk', sql`credit_limit_minor >= 0`),
    uniqueIndex('customers_org_phone_uidx')
      .on(t.organisationId, t.phone)
      .where(sql`${t.phone} IS NOT NULL AND ${t.deletedAt} IS NULL`),
  ],
);

export const sales = pgTable(
  'sales',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    receiptNumber: varchar('receipt_number', { length: 32 }).notNull(),
    cashierId: uuid('cashier_id')
      .notNull()
      .references(() => users.id),
    customerId: uuid('customer_id'),
    status: varchar('status', { length: 16 }).notNull().default('COMPLETED'),
    paymentMethod: varchar('payment_method', { length: 24 }).notNull(),
    paymentStatus: varchar('payment_status', { length: 16 }).notNull(),
    currency: char('currency', { length: 3 }).notNull().default('INR'),
    subtotalMinor: bigint('subtotal_minor', { mode: 'number' }).notNull(),
    discountMinor: bigint('discount_minor', { mode: 'number' }).notNull().default(0),
    taxMinor: bigint('tax_minor', { mode: 'number' }).notNull(),
    totalAmountMinor: bigint('total_amount_minor', { mode: 'number' }).notNull(),
    amountPaidMinor: bigint('amount_paid_minor', { mode: 'number' }).notNull(),
    amountCreditMinor: bigint('amount_credit_minor', { mode: 'number' }).notNull(),
    taxMode: varchar('tax_mode', { length: 16 }).notNull(),
    commandId: varchar('command_id', { length: 64 }),
    offlineCreatedAt: timestamp('offline_created_at', { withTimezone: true }),
    overrideBy: uuid('override_by').references(() => users.id),
    overrideReason: text('override_reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('sales_org_id_uq').on(t.organisationId, t.id),
    unique('sales_store_receipt_uq').on(t.storeId, t.receiptNumber),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'sales_org_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.customerId],
      foreignColumns: [customers.organisationId, customers.id],
      name: 'sales_org_customer_fk',
    }),
    check(
      'sales_totals_chk',
      sql`subtotal_minor - discount_minor + CASE WHEN tax_mode = 'EXCLUSIVE' THEN tax_minor ELSE 0 END = total_amount_minor`,
    ),
    check('sales_payment_split_chk', sql`amount_paid_minor + amount_credit_minor = total_amount_minor`),
    index('sales_store_created_idx').on(t.storeId, t.createdAt, t.id),
  ],
);

export const saleItems = pgTable(
  'sale_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    saleId: uuid('sale_id').notNull(),
    productId: uuid('product_id').notNull(),
    batchId: uuid('batch_id').references(() => productBatches.id),
    inputUnit: varchar('input_unit', { length: 16 }).notNull(),
    inputQuantity: numeric('input_quantity', { precision: 18, scale: 4 }).notNull(),
    quantity: numeric('quantity', { precision: 18, scale: 4 }).notNull(),
    unitPriceMinor: bigint('unit_price_minor', { mode: 'number' }).notNull(),
    discountMinor: bigint('discount_minor', { mode: 'number' }).notNull().default(0),
    taxRateBps: integer('tax_rate_bps').notNull().default(0),
    taxMinor: bigint('tax_minor', { mode: 'number' }).notNull().default(0),
    lineTotalMinor: bigint('line_total_minor', { mode: 'number' }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.saleId],
      foreignColumns: [sales.organisationId, sales.id],
      name: 'sale_items_org_sale_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'sale_items_org_product_fk',
    }),
    check('sale_items_qty_chk', sql`quantity > 0`),
    check('sale_items_unit_price_chk', sql`unit_price_minor >= 0`),
  ],
);

export const creditPayments = pgTable(
  'credit_payments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    customerId: uuid('customer_id').notNull(),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    method: varchar('method', { length: 24 }).notNull(),
    referenceNote: varchar('reference_note', { length: 120 }),
    receivedBy: uuid('received_by')
      .notNull()
      .references(() => users.id),
    commandId: varchar('command_id', { length: 64 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('credit_payments_org_id_uq').on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'credit_payments_org_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.customerId],
      foreignColumns: [customers.organisationId, customers.id],
      name: 'credit_payments_org_customer_fk',
    }),
    check('credit_payments_amount_chk', sql`amount_minor > 0`),
  ],
);

export const creditEntries = pgTable(
  'credit_entries',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    customerId: uuid('customer_id').notNull(),
    storeId: uuid('store_id').notNull(),
    saleId: uuid('sale_id'),
    paymentId: uuid('payment_id'),
    type: varchar('type', { length: 24 }).notNull(),
    amountMinor: bigint('amount_minor', { mode: 'number' }).notNull(),
    balanceAfterMinor: bigint('balance_after_minor', { mode: 'number' }).notNull(),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id),
    notes: text('notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.customerId],
      foreignColumns: [customers.organisationId, customers.id],
      name: 'credit_entries_org_customer_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'credit_entries_org_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.saleId],
      foreignColumns: [sales.organisationId, sales.id],
      name: 'credit_entries_org_sale_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.paymentId],
      foreignColumns: [creditPayments.organisationId, creditPayments.id],
      name: 'credit_entries_org_payment_fk',
    }),
    check('credit_entries_amount_chk', sql`amount_minor <> 0`),
    index('credit_entries_org_cust_created_idx').on(
      t.organisationId,
      t.customerId,
      t.createdAt,
      t.id,
    ),
  ],
);

export const saleReturns = pgTable(
  'sale_returns',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    saleId: uuid('sale_id').notNull(),
    returnNumber: varchar('return_number', { length: 32 }).notNull(),
    refundMethod: varchar('refund_method', { length: 24 }).notNull(),
    refundAmountMinor: bigint('refund_amount_minor', { mode: 'number' }).notNull(),
    reason: text('reason').notNull(),
    processedBy: uuid('processed_by')
      .notNull()
      .references(() => users.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('sale_returns_org_id_uq').on(t.organisationId, t.id),
    unique('sale_returns_store_num_uq').on(t.storeId, t.returnNumber),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'sale_returns_org_store_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.saleId],
      foreignColumns: [sales.organisationId, sales.id],
      name: 'sale_returns_org_sale_fk',
    }),
    check('sale_returns_amount_chk', sql`refund_amount_minor >= 0`),
  ],
);

export const saleReturnItems = pgTable(
  'sale_return_items',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    returnId: uuid('return_id').notNull(),
    saleItemId: uuid('sale_item_id')
      .notNull()
      .references(() => saleItems.id),
    productId: uuid('product_id').notNull(),
    batchId: uuid('batch_id').references(() => productBatches.id),
    quantity: numeric('quantity', { precision: 18, scale: 4 }).notNull(),
    refundMinor: bigint('refund_minor', { mode: 'number' }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.returnId],
      foreignColumns: [saleReturns.organisationId, saleReturns.id],
      name: 'sale_return_items_org_return_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'sale_return_items_org_product_fk',
    }),
    check('sale_return_items_qty_chk', sql`quantity > 0`),
    check('sale_return_items_refund_chk', sql`refund_minor >= 0`),
  ],
);
