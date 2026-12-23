import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  char,
  check,
  foreignKey,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { citext } from './custom-types.js';

export const organisations = pgTable('organisations', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: varchar('name', { length: 120 }).notNull(),
  slug: varchar('slug', { length: 80 }).notNull().unique(),
  currency: char('currency', { length: 3 }).notNull().default('INR'),
  taxMode: varchar('tax_mode', { length: 16 }).notNull().default('EXCLUSIVE'),
  timezone: varchar('timezone', { length: 64 }).notNull().default('Asia/Kolkata'),
  businessHoursJson: jsonb('business_hours_json').notNull().default(sql`'{}'::jsonb`),
  status: varchar('status', { length: 20 }).notNull().default('ACTIVE'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const stores = pgTable(
  'stores',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    code: varchar('code', { length: 24 }).notNull(),
    name: varchar('name', { length: 120 }).notNull(),
    address: text('address'),
    timezone: varchar('timezone', { length: 64 }).notNull().default('Asia/Kolkata'),
    allowNegativeStock: boolean('allow_negative_stock').notNull().default(false),
    active: boolean('active').notNull().default(true),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('stores_org_id_uq').on(t.organisationId, t.id),
    unique('stores_org_code_uq').on(t.organisationId, t.code),
  ],
);

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  email: citext('email').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  fullName: varchar('full_name', { length: 120 }).notNull(),
  phone: varchar('phone', { length: 24 }),
  isPlatformAdmin: boolean('is_platform_admin').notNull().default(false),
  status: varchar('status', { length: 20 }).notNull().default('ACTIVE'),
  lastLoginAt: timestamp('last_login_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const memberships = pgTable(
  'memberships',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id),
    storeId: uuid('store_id'),
    role: varchar('role', { length: 24 }).notNull(),
    status: varchar('status', { length: 20 }).notNull().default('ACTIVE'),
    invitedBy: uuid('invited_by').references(() => users.id),
    inviteTokenHash: char('invite_token_hash', { length: 64 }),
    inviteExpiresAt: timestamp('invite_expires_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'memberships_org_store_fk',
    }),
    check(
      'memberships_role_store_chk',
      sql`((role IN ('OWNER', 'ACCOUNTANT') AND store_id IS NULL) OR (role IN ('MANAGER', 'CASHIER', 'INVENTORY_CLERK') AND store_id IS NOT NULL))`,
    ),
    uniqueIndex('memberships_org_user_store_uidx').on(
      t.organisationId,
      t.userId,
      sql`COALESCE(${t.storeId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
    ),
    uniqueIndex('memberships_invite_token_hash_uidx')
      .on(t.inviteTokenHash)
      .where(sql`${t.inviteTokenHash} IS NOT NULL`),
  ],
);

export const refreshSessions = pgTable(
  'refresh_sessions',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    familyId: uuid('family_id').notNull(),
    tokenHash: char('token_hash', { length: 64 }).notNull().unique(),
    deviceId: varchar('device_id', { length: 64 }),
    userAgent: varchar('user_agent', { length: 255 }),
    ipHash: char('ip_hash', { length: 64 }),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    replacedById: uuid('replaced_by_id').references((): AnyPgColumn => refreshSessions.id),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('refresh_sessions_user_idx').on(t.userId),
    index('refresh_sessions_family_idx').on(t.familyId),
  ],
);

export const deviceRegistrations = pgTable(
  'device_registrations',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    deviceId: varchar('device_id', { length: 40 }).notNull(),
    label: varchar('label', { length: 80 }).notNull(),
    lastSeqSeen: bigint('last_seq_seen', { mode: 'number' }).notNull().default(0),
    lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
    status: varchar('status', { length: 16 }).notNull().default('ACTIVE'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'device_registrations_org_store_fk',
    }),
    unique('device_registrations_org_device_uq').on(t.organisationId, t.deviceId),
  ],
);
