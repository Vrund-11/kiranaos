import { createHash } from 'node:crypto';
import { loadDotEnvFile, loadEnv } from '@kiranaos/config';
import { sql } from 'drizzle-orm';
import { createDbClient } from './client.js';
import { categories, productBatches, products, stockBalances } from './schema/index.js';

function detId(key: string): string {
  const h = createHash('sha256').update(`kiranaos-perf:${key}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

loadDotEnvFile();
const env = loadEnv();
const TOTAL_PRODUCTS = Number(process.env.PERF_SEED_PRODUCTS ?? 5_000);
const { pool, db } = createDbClient(env.DATABASE_MIGRATE_URL ?? env.DATABASE_URL, 8);

try {
  if (env.NODE_ENV === 'production') {
    throw new Error('Perf seeder is forbidden in production.');
  }

  const orgId = '10000000-0000-4000-8000-000000000001';
  const storeId = '20000000-0000-4000-8000-000000000001';
  const catId = '40000000-0000-4000-8000-000000000001';

  const existingOrg = await db.execute(sql`SELECT 1 FROM organisations WHERE id = ${orgId} LIMIT 1`);
  if (existingOrg.rowCount === 0) {
    console.log('Seeded org missing; run pnpm db:seed first.');
    process.exit(0);
  }

  await db
    .insert(categories)
    .values({
      id: catId,
      organisationId: orgId,
      name: 'Staples & Grains',
      slug: 'staples-grains',
    })
    .onConflictDoNothing();

  const batchSize = 500;
  let inserted = 0;
  while (inserted < TOTAL_PRODUCTS) {
    const count = Math.min(batchSize, TOTAL_PRODUCTS - inserted);
    const prodRows = [];
    const balRows = [];
    const batchRows = [];

    for (let i = 0; i < count; i += 1) {
      const idx = inserted + i;
      const productId = detId(`prod:${idx}`);
      const unitCost = 2500 + (idx % 200) * 50;
      const sellPrice = Math.round(unitCost * 1.25);

      prodRows.push({
        id: productId,
        organisationId: orgId,
        categoryId: catId,
        name: `Perf Grocery Item #${idx + 1}`,
        sku: `PERF-SKU-${String(idx + 1).padStart(6, '0')}`,
        barcode: `8909${String(idx + 1).padStart(9, '0')}`,
        baseUnit: idx % 3 === 0 ? 'kg' : 'pcs',
        allowFractional: idx % 3 === 0,
        trackExpiry: idx % 2 === 0,
        costPriceMinor: unitCost,
        sellingPriceMinor: sellPrice,
        taxRateBps: 500,
        reorderLevel: '5.0000',
        active: true,
      });

      balRows.push({
        id: detId(`bal:${idx}`),
        organisationId: orgId,
        storeId,
        productId,
        quantityOnHand: '40.0000',
        quantityReserved: '0.0000',
      });

      batchRows.push({
        id: detId(`batch:${idx}`),
        organisationId: orgId,
        storeId,
        productId,
        batchNumber: `PERF-B-${idx + 1}`,
        quantity: '40.0000',
        unitCostMinor: unitCost,
        expiresAt: idx % 2 === 0 ? '2027-06-30' : null,
      });
    }

    await db.insert(products).values(prodRows).onConflictDoNothing();
    await db.insert(stockBalances).values(balRows).onConflictDoNothing();
    await db.insert(productBatches).values(batchRows).onConflictDoNothing();
    inserted += count;
  }

  await db.execute(sql`ANALYZE products`);
  await db.execute(sql`ANALYZE stock_balances`);
  await db.execute(sql`ANALYZE product_batches`);
  console.log(`Seeded up to ${TOTAL_PRODUCTS} synthetic products + stock batches cleanly.`);
} finally {
  await pool.end();
}
