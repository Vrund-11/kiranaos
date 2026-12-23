import { loadDotEnvFile, loadEnv } from '@kiranaos/config';
import { sql } from 'drizzle-orm';
import { createDbClient } from './client.js';

loadDotEnvFile();
const env = loadEnv();
const { pool, db } = createDbClient(env.DATABASE_URL, 2);

async function runPlan(label: string, query: ReturnType<typeof sql>) {
  console.log(`\n=== EXPLAIN ANALYZE: ${label} ===`);
  const res = await db.execute(query);
  for (const row of res.rows as Array<{ 'QUERY PLAN'?: string }>) {
    console.log(row['QUERY PLAN'] ?? JSON.stringify(row));
  }
}

try {
  const storeRes = await db.execute(
    sql`SELECT id, organisation_id FROM stores WHERE code = 'main-bazaar' ORDER BY id LIMIT 1`,
  );
  const row = storeRes.rows[0] as { id: string; organisation_id: string } | undefined;
  if (!row) {
    throw new Error('No seeded store found; run db:seed first.');
  }

  await runPlan(
    '1. POS catalog + store stock balance join',
    sql`EXPLAIN (ANALYZE, BUFFERS)
      SELECT p.id, p.sku, p.name, p.selling_price_minor, sb.quantity_on_hand
      FROM products p
      JOIN stock_balances sb ON sb.product_id = p.id AND sb.store_id = ${row.id}
      WHERE p.organisation_id = ${row.organisation_id} AND p.deleted_at IS NULL AND p.active = true
      ORDER BY p.name ASC
      LIMIT 50`,
  );

  await runPlan(
    '2. FEFO batch deduction scan for single product',
    sql`EXPLAIN (ANALYZE, BUFFERS)
      SELECT pb.id, pb.batch_number, pb.quantity, pb.expires_at
      FROM product_batches pb
      WHERE pb.store_id = ${row.id} AND pb.quantity > 0
      ORDER BY pb.expires_at ASC NULLS LAST, pb.received_at ASC
      LIMIT 25`,
  );

  await runPlan(
    '3. Low-stock threshold scan per store',
    sql`EXPLAIN (ANALYZE, BUFFERS)
      SELECT p.id, p.sku, sb.quantity_on_hand, p.reorder_level
      FROM stock_balances sb
      JOIN products p ON p.id = sb.product_id
      WHERE sb.store_id = ${row.id}
        AND p.deleted_at IS NULL
        AND sb.quantity_on_hand <= p.reorder_level
      LIMIT 50`,
  );

  await runPlan(
    '4. Daily sales store summary query',
    sql`EXPLAIN (ANALYZE, BUFFERS)
      SELECT count(*)::int AS sale_count, coalesce(sum(total_amount_minor), 0)::bigint AS revenue
      FROM sales
      WHERE store_id = ${row.id}
        AND status = 'COMPLETED'
        AND created_at >= now() - interval '30 days'`,
  );
} finally {
  await pool.end();
}
