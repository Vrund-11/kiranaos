import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { citext } from './custom-types.js';
import { organisations } from './tenancy.js';

export const categories = pgTable(
  'categories',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    parentId: uuid('parent_id'),
    name: varchar('name', { length: 80 }).notNull(),
    slug: varchar('slug', { length: 80 }).notNull(),
    active: boolean('active').notNull().default(true),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('categories_org_id_uq').on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.parentId],
      foreignColumns: [t.organisationId, t.id],
      name: 'categories_org_parent_fk',
    }),
    uniqueIndex('categories_org_lower_name_uidx')
      .on(t.organisationId, sql`lower(${t.name})`)
      .where(sql`${t.deletedAt} IS NULL`),
  ],
);

export const products = pgTable(
  'products',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    categoryId: uuid('category_id'),
    name: varchar('name', { length: 160 }).notNull(),
    sku: varchar('sku', { length: 64 }).notNull(),
    barcode: varchar('barcode', { length: 64 }),
    baseUnit: varchar('base_unit', { length: 16 }).notNull(),
    allowFractional: boolean('allow_fractional').notNull().default(false),
    trackExpiry: boolean('track_expiry').notNull().default(false),
    costPriceMinor: bigint('cost_price_minor', { mode: 'number' }).notNull(),
    sellingPriceMinor: bigint('selling_price_minor', { mode: 'number' }).notNull(),
    taxRateBps: integer('tax_rate_bps').notNull().default(0),
    reorderLevel: numeric('reorder_level', { precision: 18, scale: 4 }).notNull().default('0'),
    active: boolean('active').notNull().default(true),
    version: integer('version').notNull().default(1),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('products_org_id_uq').on(t.organisationId, t.id),
    foreignKey({
      columns: [t.organisationId, t.categoryId],
      foreignColumns: [categories.organisationId, categories.id],
      name: 'products_org_category_fk',
    }),
    check('products_cost_price_chk', sql`cost_price_minor >= 0`),
    check('products_selling_price_chk', sql`selling_price_minor >= 0`),
    check('products_tax_rate_bps_chk', sql`tax_rate_bps BETWEEN 0 AND 10000`),
    check('products_reorder_level_chk', sql`reorder_level >= 0`),
    uniqueIndex('products_org_sku_uidx')
      .on(t.organisationId, t.sku)
      .where(sql`${t.deletedAt} IS NULL`),
    uniqueIndex('products_org_barcode_uidx')
      .on(t.organisationId, t.barcode)
      .where(sql`${t.barcode} IS NOT NULL AND ${t.deletedAt} IS NULL`),
    index('products_org_updated_idx').on(t.organisationId, t.updatedAt, t.id),
  ],
);

export const unitConversions = pgTable(
  'unit_conversions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    productId: uuid('product_id').notNull(),
    unitCode: varchar('unit_code', { length: 16 }).notNull(),
    factorToBase: numeric('factor_to_base', { precision: 18, scale: 6 }).notNull(),
    barcode: varchar('barcode', { length: 64 }),
    isDefaultPurchaseUnit: boolean('is_default_purchase_unit').notNull().default(false),
    isDefaultSaleUnit: boolean('is_default_sale_unit').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'unit_conversions_org_product_fk',
    }),
    check('unit_conversions_factor_chk', sql`factor_to_base > 0`),
    unique('unit_conversions_org_prod_unit_uq').on(t.organisationId, t.productId, t.unitCode),
    uniqueIndex('unit_conversions_org_barcode_uidx')
      .on(t.organisationId, t.barcode)
      .where(sql`${t.barcode} IS NOT NULL`),
  ],
);

export const suppliers = pgTable(
  'suppliers',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    name: varchar('name', { length: 140 }).notNull(),
    contactName: varchar('contact_name', { length: 100 }),
    phone: varchar('phone', { length: 24 }),
    email: citext('email'),
    address: text('address'),
    gstin: varchar('gstin', { length: 24 }),
    notes: text('notes'),
    active: boolean('active').notNull().default(true),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique('suppliers_org_id_uq').on(t.organisationId, t.id)],
);

export const productSuppliers = pgTable(
  'product_suppliers',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    productId: uuid('product_id').notNull(),
    supplierId: uuid('supplier_id').notNull(),
    supplierSku: varchar('supplier_sku', { length: 64 }),
    lastUnitCostMinor: bigint('last_unit_cost_minor', { mode: 'number' }),
    leadTimeDays: integer('lead_time_days'),
    isPrimary: boolean('is_primary').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.organisationId, t.productId, t.supplierId] }),
    foreignKey({
      columns: [t.organisationId, t.productId],
      foreignColumns: [products.organisationId, products.id],
      name: 'product_suppliers_org_product_fk',
    }),
    foreignKey({
      columns: [t.organisationId, t.supplierId],
      foreignColumns: [suppliers.organisationId, suppliers.id],
      name: 'product_suppliers_org_supplier_fk',
    }),
    check(
      'product_suppliers_cost_chk',
      sql`last_unit_cost_minor IS NULL OR last_unit_cost_minor >= 0`,
    ),
    check('product_suppliers_lead_chk', sql`lead_time_days IS NULL OR lead_time_days >= 0`),
  ],
);
