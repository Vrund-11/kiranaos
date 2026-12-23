import { sql } from 'drizzle-orm';
import {
  bigint,
  char,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  varchar,
} from 'drizzle-orm/pg-core';
import { organisations, stores, users } from './tenancy.js';

export const syncCommands = pgTable(
  'sync_commands',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    deviceId: varchar('device_id', { length: 40 }).notNull(),
    deviceSeq: bigint('device_seq', { mode: 'number' }).notNull(),
    commandId: varchar('command_id', { length: 64 }).notNull(),
    commandType: varchar('command_type', { length: 32 }).notNull(),
    actorUserId: uuid('actor_user_id').references(() => users.id),
    payloadHash: char('payload_hash', { length: 64 }).notNull(),
    payloadJson: jsonb('payload_json').notNull(),
    status: varchar('status', { length: 16 }).notNull(),
    resultJson: jsonb('result_json'),
    conflictJson: jsonb('conflict_json'),
    resolvedBy: uuid('resolved_by').references(() => users.id),
    resolutionAction: varchar('resolution_action', { length: 32 }),
    receivedAt: timestamp('received_at', { withTimezone: true }).notNull().defaultNow(),
    appliedAt: timestamp('applied_at', { withTimezone: true }),
    resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'sync_commands_org_store_fk',
    }),
    check('sync_commands_device_seq_chk', sql`device_seq >= 1`),
    unique('sync_commands_org_command_id_uq').on(t.organisationId, t.commandId),
    unique('sync_commands_org_device_seq_uq').on(t.organisationId, t.deviceId, t.deviceSeq),
  ],
);

export const idempotencyKeys = pgTable(
  'idempotency_keys',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id'),
    actorId: uuid('actor_id')
      .notNull()
      .references(() => users.id),
    routeKey: varchar('route_key', { length: 120 }).notNull(),
    idemKey: varchar('idem_key', { length: 128 }).notNull(),
    requestHash: char('request_hash', { length: 64 }).notNull(),
    statusCode: smallint('status_code').notNull(),
    responseJson: jsonb('response_json').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'idempotency_keys_org_store_fk',
    }),
    uniqueIndex('idempotency_keys_scope_uidx').on(
      t.organisationId,
      t.actorId,
      sql`COALESCE(${t.storeId}, '00000000-0000-0000-0000-000000000000'::uuid)`,
      t.routeKey,
      t.idemKey,
    ),
    index('idempotency_keys_expires_idx').on(t.expiresAt),
  ],
);

export const deadLetterJobs = pgTable(
  'dead_letter_jobs',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    queueName: varchar('queue_name', { length: 64 }).notNull(),
    jobId: varchar('job_id', { length: 128 }).notNull(),
    organisationId: uuid('organisation_id').references(() => organisations.id),
    storeId: uuid('store_id'),
    eventType: varchar('event_type', { length: 64 }),
    attemptsMade: smallint('attempts_made').notNull().default(0),
    payloadJson: jsonb('payload_json').notNull().default(sql`'{}'::jsonb`),
    lastError: text('last_error'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique('dead_letter_jobs_queue_job_uq').on(t.queueName, t.jobId),
    index('dead_letter_jobs_org_created_idx').on(t.organisationId, t.createdAt),
  ],
);

export const outboxEvents = pgTable(
  'outbox_events',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id'),
    eventType: varchar('event_type', { length: 64 }).notNull(),
    aggregateType: varchar('aggregate_type', { length: 32 }).notNull(),
    aggregateId: uuid('aggregate_id').notNull(),
    payloadJson: jsonb('payload_json').notNull(),
    status: varchar('status', { length: 16 }).notNull().default('PENDING'),
    attempts: smallint('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastError: text('last_error'),
    publishedAt: timestamp('published_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'outbox_events_org_store_fk',
    }),
  ],
);

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id'),
    userId: uuid('user_id').references(() => users.id),
    targetRole: varchar('target_role', { length: 24 }),
    type: varchar('type', { length: 40 }).notNull(),
    severity: varchar('severity', { length: 12 }).notNull(),
    dedupKey: varchar('dedup_key', { length: 160 }),
    title: varchar('title', { length: 140 }).notNull(),
    body: text('body').notNull(),
    metaJson: jsonb('meta_json').notNull().default(sql`'{}'::jsonb`),
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'notifications_org_store_fk',
    }),
    uniqueIndex('notifications_org_dedup_uidx')
      .on(t.organisationId, t.dedupKey)
      .where(sql`${t.dedupKey} IS NOT NULL`),
  ],
);

export const dailySalesRollups = pgTable(
  'daily_sales_rollups',
  {
    organisationId: uuid('organisation_id')
      .notNull()
      .references(() => organisations.id),
    storeId: uuid('store_id').notNull(),
    businessDate: date('business_date').notNull(),
    salesCount: integer('sales_count').notNull().default(0),
    grossMinor: bigint('gross_minor', { mode: 'number' }).notNull().default(0),
    discountMinor: bigint('discount_minor', { mode: 'number' }).notNull().default(0),
    taxMinor: bigint('tax_minor', { mode: 'number' }).notNull().default(0),
    netMinor: bigint('net_minor', { mode: 'number' }).notNull().default(0),
    cashMinor: bigint('cash_minor', { mode: 'number' }).notNull().default(0),
    creditMinor: bigint('credit_minor', { mode: 'number' }).notNull().default(0),
    digitalMockMinor: bigint('digital_mock_minor', { mode: 'number' }).notNull().default(0),
    computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.storeId, t.businessDate] }),
    foreignKey({
      columns: [t.organisationId, t.storeId],
      foreignColumns: [stores.organisationId, stores.id],
      name: 'daily_sales_rollups_org_store_fk',
    }),
  ],
);
