import type { Logger } from 'pino';
import type { Queryable } from '../db.js';
import type { Mailer } from '../mailer.js';

export const EXPIRY_WARNING_DAYS = 7;

export type InventoryAlertType = 'LOW_STOCK' | 'EXPIRING_SOON' | 'EXPIRED_BATCH';
export type AlertSeverity = 'INFO' | 'WARN' | 'CRITICAL';

export interface InventoryAlertJobPayload {
  organisationId?: string;
  storeId?: string;
  productIds?: string[];
  warningDays?: number;
}

export type LowStockRow = {
  organisation_id: string;
  store_id: string;
  store_name: string;
  store_timezone: string;
  product_id: string;
  product_name: string;
  sku: string;
  base_unit: string;
  quantity_on_hand: string;
  reorder_level: string;
  local_date: string;
};

export type ExpiringBatchRow = {
  organisation_id: string;
  store_id: string;
  store_name: string;
  product_id: string;
  product_name: string;
  sku: string;
  batch_id: string;
  batch_number: string;
  quantity: string;
  expires_at: string;
  local_date: string;
};

export interface InventoryAlertClassification {
  type: InventoryAlertType;
  severity: AlertSeverity;
}

export function classifyStockAlert(
  quantityOnHand: number | string,
  reorderLevel: number | string,
): InventoryAlertClassification | null {
  const qty = Number(quantityOnHand);
  const threshold = Number(reorderLevel);
  if (!Number.isFinite(qty) || !Number.isFinite(threshold)) return null;
  if (qty > threshold) return null;
  return {
    type: 'LOW_STOCK',
    severity: qty <= 0 ? 'CRITICAL' : 'WARN',
  };
}

export function classifyBatchExpiry(
  expiresAtIsoDate: string,
  referenceIsoDate: string,
  warningDays = EXPIRY_WARNING_DAYS,
): InventoryAlertClassification | null {
  const expiryMs = Date.parse(`${expiresAtIsoDate.slice(0, 10)}T00:00:00Z`);
  const refMs = Date.parse(`${referenceIsoDate.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(expiryMs) || Number.isNaN(refMs)) return null;

  const daysRemaining = Math.floor((expiryMs - refMs) / 86_400_000);
  if (daysRemaining <= 0) {
    return { type: 'EXPIRED_BATCH', severity: 'CRITICAL' };
  }
  if (daysRemaining <= warningDays) {
    return { type: 'EXPIRING_SOON', severity: 'WARN' };
  }
  return null;
}

export function buildAlertDedupKey(params: {
  alertType: InventoryAlertType;
  storeId: string;
  entityId: string;
  localDate: string;
}): string {
  return `${params.alertType.toLowerCase()}:${params.storeId}:${params.entityId}:${params.localDate}`.slice(
    0,
    160,
  );
}

async function getStoreAlertRecipients(
  db: Queryable,
  organisationId: string,
  storeId: string,
): Promise<string[]> {
  const res = await db.query<{ email: string }>(
    `SELECT DISTINCT u.email
     FROM memberships m
     JOIN users u ON u.id = m.user_id
     WHERE m.organisation_id = $1
       AND m.status = 'ACTIVE'
       AND u.status = 'ACTIVE'
       AND (
         m.role = 'OWNER'
         OR (m.role = 'MANAGER' AND m.store_id = $2)
       )`,
    [organisationId, storeId],
  );
  return res.rows.map((r) => r.email).filter((e) => typeof e === 'string' && e.length > 0);
}

async function insertDeduplicatedNotification(
  db: Queryable,
  params: {
    organisationId: string;
    storeId: string;
    type: InventoryAlertType;
    severity: AlertSeverity;
    dedupKey: string;
    title: string;
    body: string;
    meta: Record<string, unknown>;
  },
): Promise<string | null> {
  const res = await db.query<{ id: string }>(
    `INSERT INTO notifications (
       organisation_id, store_id, target_role, type, severity, dedup_key, title, body, meta_json
     ) VALUES ($1, $2, 'MANAGER', $3, $4, $5, $6, $7, $8::jsonb)
     ON CONFLICT (organisation_id, dedup_key) WHERE dedup_key IS NOT NULL
     DO NOTHING
     RETURNING id`,
    [
      params.organisationId,
      params.storeId,
      params.type,
      params.severity,
      params.dedupKey,
      params.title.slice(0, 140),
      params.body,
      JSON.stringify(params.meta),
    ],
  );
  return res.rows[0]?.id ?? null;
}

export interface InventoryAlertsResult {
  lowStockAlertsCreated: number;
  expiryAlertsCreated: number;
  emailsSent: number;
}

export async function handleInventoryAlerts(
  deps: { db: Queryable; mailer: Mailer; logger: Logger },
  payload: InventoryAlertJobPayload,
): Promise<InventoryAlertsResult> {
  const warningDays = payload.warningDays ?? EXPIRY_WARNING_DAYS;
  const orgFilter = payload.organisationId ?? null;
  const storeFilter = payload.storeId ?? null;
  const productIdsFilter =
    payload.productIds && payload.productIds.length > 0 ? payload.productIds : null;

  const lowStockRes = await deps.db.query<LowStockRow>(
    `SELECT
       sb.organisation_id,
       sb.store_id,
       s.name AS store_name,
       s.timezone AS store_timezone,
       sb.product_id,
       p.name AS product_name,
       p.sku,
       p.base_unit,
       sb.quantity_on_hand::text AS quantity_on_hand,
       p.reorder_level::text AS reorder_level,
       (NOW() AT TIME ZONE s.timezone)::date::text AS local_date
     FROM stock_balances sb
     JOIN products p ON p.id = sb.product_id AND p.organisation_id = sb.organisation_id
     JOIN stores s ON s.id = sb.store_id AND s.organisation_id = sb.organisation_id
     WHERE p.deleted_at IS NULL
       AND p.active = true
       AND s.deleted_at IS NULL
       AND s.active = true
       AND sb.quantity_on_hand <= p.reorder_level
       AND ($1::uuid IS NULL OR sb.organisation_id = $1)
       AND ($2::uuid IS NULL OR sb.store_id = $2)
       AND ($3::uuid[] IS NULL OR sb.product_id = ANY($3::uuid[]))`,
    [orgFilter, storeFilter, productIdsFilter],
  );

  const expiringRes = await deps.db.query<ExpiringBatchRow>(
    `SELECT
       pb.organisation_id,
       pb.store_id,
       s.name AS store_name,
       pb.product_id,
       p.name AS product_name,
       p.sku,
       pb.id AS batch_id,
       pb.batch_number,
       pb.quantity::text AS quantity,
       pb.expires_at::text AS expires_at,
       (NOW() AT TIME ZONE s.timezone)::date::text AS local_date
     FROM product_batches pb
     JOIN products p ON p.id = pb.product_id AND p.organisation_id = pb.organisation_id
     JOIN stores s ON s.id = pb.store_id AND s.organisation_id = pb.organisation_id
     WHERE pb.quantity > 0
       AND pb.expires_at IS NOT NULL
       AND p.deleted_at IS NULL
       AND p.active = true
       AND s.deleted_at IS NULL
       AND s.active = true
       AND pb.expires_at <= ((NOW() AT TIME ZONE s.timezone)::date + make_interval(days => $4))
       AND ($1::uuid IS NULL OR pb.organisation_id = $1)
       AND ($2::uuid IS NULL OR pb.store_id = $2)
       AND ($3::uuid[] IS NULL OR pb.product_id = ANY($3::uuid[]))`,
    [orgFilter, storeFilter, productIdsFilter, warningDays],
  );

  let lowStockAlertsCreated = 0;
  let expiryAlertsCreated = 0;
  let emailsSent = 0;
  const recipientCache = new Map<string, string[]>();

  const getRecipients = async (orgId: string, storeId: string): Promise<string[]> => {
    const key = `${orgId}:${storeId}`;
    const cached = recipientCache.get(key);
    if (cached) return cached;
    const recipients = await getStoreAlertRecipients(deps.db, orgId, storeId);
    recipientCache.set(key, recipients);
    return recipients;
  };

  for (const row of lowStockRes.rows) {
    const classification = classifyStockAlert(row.quantity_on_hand, row.reorder_level);
    if (!classification) continue;

    const dedupKey = buildAlertDedupKey({
      alertType: classification.type,
      storeId: row.store_id,
      entityId: row.product_id,
      localDate: row.local_date,
    });
    const title = `Low stock: ${row.product_name} (${row.sku})`;
    const body = `Store ${row.store_name} has ${row.quantity_on_hand} ${row.base_unit} remaining (reorder level ${row.reorder_level} ${row.base_unit}).`;

    const insertedId = await insertDeduplicatedNotification(deps.db, {
      organisationId: row.organisation_id,
      storeId: row.store_id,
      type: classification.type,
      severity: classification.severity,
      dedupKey,
      title,
      body,
      meta: {
        productId: row.product_id,
        sku: row.sku,
        quantityOnHand: row.quantity_on_hand,
        reorderLevel: row.reorder_level,
        localDate: row.local_date,
      },
    });

    if (insertedId) {
      lowStockAlertsCreated++;
      const recipients = await getRecipients(row.organisation_id, row.store_id);
      if (recipients.length > 0) {
        try {
          await deps.mailer.send({
            to: recipients,
            subject: `[KiranaOS ${classification.severity}] ${title}`,
            text: body,
          });
          emailsSent++;
        } catch (err) {
          deps.logger.warn(
            { err, storeId: row.store_id, productId: row.product_id },
            'Failed sending low-stock alert email; in-app notification preserved',
          );
        }
      }
    }
  }

  for (const row of expiringRes.rows) {
    const classification = classifyBatchExpiry(row.expires_at, row.local_date, warningDays);
    if (!classification) continue;

    const dedupKey = buildAlertDedupKey({
      alertType: classification.type,
      storeId: row.store_id,
      entityId: row.batch_id,
      localDate: row.local_date,
    });
    const verb = classification.type === 'EXPIRED_BATCH' ? 'Expired batch' : 'Expiring soon';
    const title = `${verb}: ${row.product_name} (${row.batch_number})`;
    const body = `Batch ${row.batch_number} of ${row.product_name} (${row.sku}) in ${row.store_name} has qty ${row.quantity} with expiry ${row.expires_at}.`;

    const insertedId = await insertDeduplicatedNotification(deps.db, {
      organisationId: row.organisation_id,
      storeId: row.store_id,
      type: classification.type,
      severity: classification.severity,
      dedupKey,
      title,
      body,
      meta: {
        productId: row.product_id,
        batchId: row.batch_id,
        batchNumber: row.batch_number,
        quantity: row.quantity,
        expiresAt: row.expires_at,
        localDate: row.local_date,
      },
    });

    if (insertedId) {
      expiryAlertsCreated++;
      const recipients = await getRecipients(row.organisation_id, row.store_id);
      if (recipients.length > 0) {
        try {
          await deps.mailer.send({
            to: recipients,
            subject: `[KiranaOS ${classification.severity}] ${title}`,
            text: body,
          });
          emailsSent++;
        } catch (err) {
          deps.logger.warn(
            { err, storeId: row.store_id, batchId: row.batch_id },
            'Failed sending expiry alert email; in-app notification preserved',
          );
        }
      }
    }
  }

  deps.logger.info(
    { lowStockAlertsCreated, expiryAlertsCreated, emailsSent },
    'Completed inventory alerts check',
  );

  return { lowStockAlertsCreated, expiryAlertsCreated, emailsSent };
}
