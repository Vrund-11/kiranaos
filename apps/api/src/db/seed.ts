import { hash } from '@node-rs/argon2';
import { loadDotEnvFile, loadEnv } from '@kiranaos/config';
import { createDbClient, type Database } from './client.js';
import {
  categories,
  customers,
  inventoryLedger,
  memberships,
  organisations,
  productBatches,
  productSuppliers,
  products,
  stockBalances,
  stores,
  suppliers,
  unitConversions,
  users,
} from './schema/index.js';

const ARGON2ID_OPTS = {
  algorithm: 2 as const, // Argon2id
  memoryCost: 65_536,
  timeCost: 3,
  parallelism: 1,
};

const SEED_IDS = {
  orgs: {
    lakshmi: '10000000-0000-4000-8000-000000000001',
    corner: '10000000-0000-4000-8000-000000000002',
  },
  stores: {
    mainBazaar: '20000000-0000-4000-8000-000000000001',
    stationRoad: '20000000-0000-4000-8000-000000000002',
    cornerMain: '20000000-0000-4000-8000-000000000003',
  },
  users: {
    platform: '30000000-0000-4000-8000-000000000001',
    owner: '30000000-0000-4000-8000-000000000002',
    manager: '30000000-0000-4000-8000-000000000003',
    cashier: '30000000-0000-4000-8000-000000000004',
    clerk: '30000000-0000-4000-8000-000000000005',
    accountant: '30000000-0000-4000-8000-000000000006',
    cornerOwner: '30000000-0000-4000-8000-000000000007',
  },
  categories: {
    staples: '40000000-0000-4000-8000-000000000001',
    dairy: '40000000-0000-4000-8000-000000000002',
    beverages: '40000000-0000-4000-8000-000000000003',
    household: '40000000-0000-4000-8000-000000000004',
    cornerStaples: '40000000-0000-4000-8000-000000000005',
  },
  suppliers: {
    gupta: '50000000-0000-4000-8000-000000000001',
    nandini: '50000000-0000-4000-8000-000000000002',
  },
  customers: {
    ramesh: '60000000-0000-4000-8000-000000000001',
    sunita: '60000000-0000-4000-8000-000000000002',
  },
} as const;

function uuidAt(prefix: string, index: number): string {
  return `${prefix}-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

export async function seedDatabase(db: Database): Promise<void> {
  const passwordHash = await hash('KiranaDev123!', ARGON2ID_OPTS);

  await db
    .insert(organisations)
    .values([
      {
        id: SEED_IDS.orgs.lakshmi,
        name: 'Lakshmi Mart',
        slug: 'lakshmi-mart',
        currency: 'INR',
        taxMode: 'INCLUSIVE',
        timezone: 'Asia/Kolkata',
      },
      {
        id: SEED_IDS.orgs.corner,
        name: 'Corner Grocer',
        slug: 'corner-grocer',
        currency: 'INR',
        taxMode: 'EXCLUSIVE',
        timezone: 'Asia/Kolkata',
      },
    ])
    .onConflictDoNothing();

  await db
    .insert(stores)
    .values([
      {
        id: SEED_IDS.stores.mainBazaar,
        organisationId: SEED_IDS.orgs.lakshmi,
        code: 'main-bazaar',
        name: 'Main Bazaar',
        address: '14 Main Bazaar Road, Bengaluru',
        timezone: 'Asia/Kolkata',
        allowNegativeStock: false,
      },
      {
        id: SEED_IDS.stores.stationRoad,
        organisationId: SEED_IDS.orgs.lakshmi,
        code: 'station-road',
        name: 'Station Road',
        address: '82 Station Road, Bengaluru',
        timezone: 'Asia/Kolkata',
        allowNegativeStock: false,
      },
      {
        id: SEED_IDS.stores.cornerMain,
        organisationId: SEED_IDS.orgs.corner,
        code: 'corner-main',
        name: 'Corner Main',
        address: '5 Park Lane, Mysuru',
        timezone: 'Asia/Kolkata',
        allowNegativeStock: false,
      },
    ])
    .onConflictDoNothing();

  await db
    .insert(users)
    .values([
      {
        id: SEED_IDS.users.platform,
        email: 'platform@kiranaos.example',
        passwordHash,
        fullName: 'Platform Admin',
        isPlatformAdmin: true,
        status: 'ACTIVE',
      },
      {
        id: SEED_IDS.users.owner,
        email: 'owner@lakshmi.example',
        passwordHash,
        fullName: 'Lakshmi Owner',
        phone: '+919800000001',
        status: 'ACTIVE',
      },
      {
        id: SEED_IDS.users.manager,
        email: 'manager@lakshmi.example',
        passwordHash,
        fullName: 'Arjun Manager',
        phone: '+919800000002',
        status: 'ACTIVE',
      },
      {
        id: SEED_IDS.users.cashier,
        email: 'cashier@lakshmi.example',
        passwordHash,
        fullName: 'Priya Cashier',
        phone: '+919800000003',
        status: 'ACTIVE',
      },
      {
        id: SEED_IDS.users.clerk,
        email: 'clerk@lakshmi.example',
        passwordHash,
        fullName: 'Vikram Clerk',
        phone: '+919800000004',
        status: 'ACTIVE',
      },
      {
        id: SEED_IDS.users.accountant,
        email: 'accountant@lakshmi.example',
        passwordHash,
        fullName: 'Meera Accountant',
        phone: '+919800000005',
        status: 'ACTIVE',
      },
      {
        id: SEED_IDS.users.cornerOwner,
        email: 'owner@corner.example',
        passwordHash,
        fullName: 'Corner Owner',
        phone: '+919800000006',
        status: 'ACTIVE',
      },
    ])
    .onConflictDoNothing();

  await db
    .insert(memberships)
    .values([
      {
        id: uuidAt('31000000', 1),
        organisationId: SEED_IDS.orgs.lakshmi,
        userId: SEED_IDS.users.owner,
        storeId: null,
        role: 'OWNER',
        status: 'ACTIVE',
      },
      {
        id: uuidAt('31000000', 2),
        organisationId: SEED_IDS.orgs.lakshmi,
        userId: SEED_IDS.users.manager,
        storeId: SEED_IDS.stores.mainBazaar,
        role: 'MANAGER',
        status: 'ACTIVE',
      },
      {
        id: uuidAt('31000000', 3),
        organisationId: SEED_IDS.orgs.lakshmi,
        userId: SEED_IDS.users.cashier,
        storeId: SEED_IDS.stores.mainBazaar,
        role: 'CASHIER',
        status: 'ACTIVE',
      },
      {
        id: uuidAt('31000000', 4),
        organisationId: SEED_IDS.orgs.lakshmi,
        userId: SEED_IDS.users.clerk,
        storeId: SEED_IDS.stores.mainBazaar,
        role: 'INVENTORY_CLERK',
        status: 'ACTIVE',
      },
      {
        id: uuidAt('31000000', 5),
        organisationId: SEED_IDS.orgs.lakshmi,
        userId: SEED_IDS.users.accountant,
        storeId: null,
        role: 'ACCOUNTANT',
        status: 'ACTIVE',
      },
      {
        id: uuidAt('31000000', 6),
        organisationId: SEED_IDS.orgs.corner,
        userId: SEED_IDS.users.cornerOwner,
        storeId: null,
        role: 'OWNER',
        status: 'ACTIVE',
      },
    ])
    .onConflictDoNothing();

  await db
    .insert(categories)
    .values([
      {
        id: SEED_IDS.categories.staples,
        organisationId: SEED_IDS.orgs.lakshmi,
        name: 'Staples & Grains',
        slug: 'staples-grains',
      },
      {
        id: SEED_IDS.categories.dairy,
        organisationId: SEED_IDS.orgs.lakshmi,
        name: 'Dairy & Fresh',
        slug: 'dairy-fresh',
      },
      {
        id: SEED_IDS.categories.beverages,
        organisationId: SEED_IDS.orgs.lakshmi,
        name: 'Beverages & Snacks',
        slug: 'beverages-snacks',
      },
      {
        id: SEED_IDS.categories.household,
        organisationId: SEED_IDS.orgs.lakshmi,
        name: 'Household Care',
        slug: 'household-care',
      },
      {
        id: SEED_IDS.categories.cornerStaples,
        organisationId: SEED_IDS.orgs.corner,
        name: 'Corner Staples',
        slug: 'corner-staples',
      },
    ])
    .onConflictDoNothing();

  await db
    .insert(suppliers)
    .values([
      {
        id: SEED_IDS.suppliers.gupta,
        organisationId: SEED_IDS.orgs.lakshmi,
        name: 'Gupta Wholesale Grains',
        contactName: 'Rajesh Gupta',
        phone: '+919811112222',
        email: 'orders@guptagrains.example',
        address: 'APMC Yard, Yeshwanthpur',
      },
      {
        id: SEED_IDS.suppliers.nandini,
        organisationId: SEED_IDS.orgs.lakshmi,
        name: 'Nandini Dairy Distributors',
        contactName: 'Kavitha Rao',
        phone: '+919822223333',
        email: 'dispatch@nandinidist.example',
        address: 'Dairy Circle, Bengaluru',
      },
    ])
    .onConflictDoNothing();

  const lakshmiProducts = [
    {
      idx: 1,
      categoryId: SEED_IDS.categories.staples,
      name: 'Sona Masoori Rice (Loose)',
      sku: 'LAK-RICE-01',
      barcode: '8901000000011',
      baseUnit: 'kg',
      allowFractional: true,
      trackExpiry: false,
      costPriceMinor: 5200,
      sellingPriceMinor: 6400,
      taxRateBps: 500,
      reorderLevel: '20.0000',
      qtyMain: '100.0000',
      qtyStation: '40.0000',
      expiresAt: null,
      supplierId: SEED_IDS.suppliers.gupta,
    },
    {
      idx: 2,
      categoryId: SEED_IDS.categories.staples,
      name: 'Toor Dal Premium',
      sku: 'LAK-DAL-02',
      barcode: '8901000000028',
      baseUnit: 'kg',
      allowFractional: true,
      trackExpiry: false,
      costPriceMinor: 11800,
      sellingPriceMinor: 14200,
      taxRateBps: 500,
      reorderLevel: '15.0000',
      qtyMain: '50.0000',
      qtyStation: '25.0000',
      expiresAt: null,
      supplierId: SEED_IDS.suppliers.gupta,
    },
    {
      idx: 3,
      categoryId: SEED_IDS.categories.staples,
      name: 'Chakki Fresh Atta 5kg',
      sku: 'LAK-ATTA-03',
      barcode: '8901000000035',
      baseUnit: 'pack',
      allowFractional: false,
      trackExpiry: true,
      costPriceMinor: 21000,
      sellingPriceMinor: 24500,
      taxRateBps: 500,
      reorderLevel: '10.0000',
      qtyMain: '30.0000',
      qtyStation: '15.0000',
      expiresAt: '2027-06-30',
      supplierId: SEED_IDS.suppliers.gupta,
    },
    {
      idx: 4,
      categoryId: SEED_IDS.categories.staples,
      name: 'Refined Sunflower Oil',
      sku: 'LAK-OIL-04',
      barcode: '8901000000042',
      baseUnit: 'l',
      allowFractional: true,
      trackExpiry: true,
      costPriceMinor: 12500,
      sellingPriceMinor: 14800,
      taxRateBps: 500,
      reorderLevel: '12.0000',
      qtyMain: '40.0000',
      qtyStation: '20.0000',
      expiresAt: '2027-09-30',
      supplierId: SEED_IDS.suppliers.gupta,
    },
    {
      idx: 5,
      categoryId: SEED_IDS.categories.dairy,
      name: 'Toned Milk Pouch 500ml',
      sku: 'LAK-MILK-05',
      barcode: '8901000000059',
      baseUnit: 'pcs',
      allowFractional: false,
      trackExpiry: true,
      costPriceMinor: 2400,
      sellingPriceMinor: 2800,
      taxRateBps: 0,
      reorderLevel: '20.0000',
      qtyMain: '60.0000',
      qtyStation: '30.0000',
      expiresAt: '2027-01-15',
      supplierId: SEED_IDS.suppliers.nandini,
    },
    {
      idx: 6,
      categoryId: SEED_IDS.categories.dairy,
      name: 'Fresh Curd Cup 400g',
      sku: 'LAK-CURD-06',
      barcode: '8901000000066',
      baseUnit: 'pcs',
      allowFractional: false,
      trackExpiry: true,
      costPriceMinor: 3200,
      sellingPriceMinor: 3800,
      taxRateBps: 500,
      reorderLevel: '10.0000',
      qtyMain: '24.0000',
      qtyStation: '12.0000',
      expiresAt: '2027-01-10',
      supplierId: SEED_IDS.suppliers.nandini,
    },
    {
      idx: 7,
      categoryId: SEED_IDS.categories.staples,
      name: 'White Crystal Sugar',
      sku: 'LAK-SUG-07',
      barcode: '8901000000073',
      baseUnit: 'kg',
      allowFractional: true,
      trackExpiry: false,
      costPriceMinor: 3800,
      sellingPriceMinor: 4600,
      taxRateBps: 500,
      reorderLevel: '15.0000',
      qtyMain: '80.0000',
      qtyStation: '35.0000',
      expiresAt: null,
      supplierId: SEED_IDS.suppliers.gupta,
    },
    {
      idx: 8,
      categoryId: SEED_IDS.categories.beverages,
      name: 'Assam CTC Tea 250g',
      sku: 'LAK-TEA-08',
      barcode: '8901000000080',
      baseUnit: 'pack',
      allowFractional: false,
      trackExpiry: true,
      costPriceMinor: 9500,
      sellingPriceMinor: 11500,
      taxRateBps: 500,
      reorderLevel: '8.0000',
      qtyMain: '25.0000',
      qtyStation: '10.0000',
      expiresAt: '2027-11-30',
      supplierId: SEED_IDS.suppliers.gupta,
    },
    {
      idx: 9,
      categoryId: SEED_IDS.categories.beverages,
      name: 'Marie Biscuits Family Pack',
      sku: 'LAK-BISC-09',
      barcode: '8901000000097',
      baseUnit: 'pcs',
      allowFractional: false,
      trackExpiry: true,
      costPriceMinor: 2500,
      sellingPriceMinor: 3000,
      taxRateBps: 1800,
      reorderLevel: '12.0000',
      qtyMain: '48.0000',
      qtyStation: '24.0000',
      expiresAt: '2027-08-31',
      supplierId: SEED_IDS.suppliers.gupta,
    },
    {
      idx: 10,
      categoryId: SEED_IDS.categories.household,
      name: 'Herbal Bath Soap 100g',
      sku: 'LAK-SOAP-10',
      barcode: '8901000000103',
      baseUnit: 'pcs',
      allowFractional: false,
      trackExpiry: true,
      costPriceMinor: 2900,
      sellingPriceMinor: 3600,
      taxRateBps: 1800,
      reorderLevel: '15.0000',
      qtyMain: '40.0000',
      qtyStation: '20.0000',
      expiresAt: '2028-03-31',
      supplierId: SEED_IDS.suppliers.gupta,
    },
  ];

  for (const item of lakshmiProducts) {
    const productId = uuidAt('70000000', item.idx);
    await db
      .insert(products)
      .values({
        id: productId,
        organisationId: SEED_IDS.orgs.lakshmi,
        categoryId: item.categoryId,
        name: item.name,
        sku: item.sku,
        barcode: item.barcode,
        baseUnit: item.baseUnit,
        allowFractional: item.allowFractional,
        trackExpiry: item.trackExpiry,
        costPriceMinor: item.costPriceMinor,
        sellingPriceMinor: item.sellingPriceMinor,
        taxRateBps: item.taxRateBps,
        reorderLevel: item.reorderLevel,
      })
      .onConflictDoNothing();

    await db
      .insert(productSuppliers)
      .values({
        organisationId: SEED_IDS.orgs.lakshmi,
        productId,
        supplierId: item.supplierId,
        lastUnitCostMinor: item.costPriceMinor,
        leadTimeDays: 2,
        isPrimary: true,
      })
      .onConflictDoNothing();

    if (item.baseUnit === 'kg') {
      await db
        .insert(unitConversions)
        .values({
          id: uuidAt('71000000', item.idx),
          organisationId: SEED_IDS.orgs.lakshmi,
          productId,
          unitCode: 'g',
          factorToBase: '0.001000',
          isDefaultSaleUnit: false,
        })
        .onConflictDoNothing();
    } else if (item.baseUnit === 'l') {
      await db
        .insert(unitConversions)
        .values({
          id: uuidAt('71000000', item.idx),
          organisationId: SEED_IDS.orgs.lakshmi,
          productId,
          unitCode: 'ml',
          factorToBase: '0.001000',
          isDefaultSaleUnit: false,
        })
        .onConflictDoNothing();
    }

    const storeEntries = [
      {
        storeId: SEED_IDS.stores.mainBazaar,
        qty: item.qtyMain,
        batchId: uuidAt('72000000', item.idx * 2 - 1),
        balanceId: uuidAt('73000000', item.idx * 2 - 1),
        ledgerId: uuidAt('74000000', item.idx * 2 - 1),
        batchCode: `OPEN-MAIN-${item.idx}`,
      },
      {
        storeId: SEED_IDS.stores.stationRoad,
        qty: item.qtyStation,
        batchId: uuidAt('72000000', item.idx * 2),
        balanceId: uuidAt('73000000', item.idx * 2),
        ledgerId: uuidAt('74000000', item.idx * 2),
        batchCode: `OPEN-STN-${item.idx}`,
      },
    ];

    for (const entry of storeEntries) {
      await db
        .insert(productBatches)
        .values({
          id: entry.batchId,
          organisationId: SEED_IDS.orgs.lakshmi,
          storeId: entry.storeId,
          productId,
          batchNumber: entry.batchCode,
          quantity: entry.qty,
          unitCostMinor: item.costPriceMinor,
          expiresAt: item.expiresAt,
        })
        .onConflictDoNothing();

      await db
        .insert(stockBalances)
        .values({
          id: entry.balanceId,
          organisationId: SEED_IDS.orgs.lakshmi,
          storeId: entry.storeId,
          productId,
          quantityOnHand: entry.qty,
          quantityReserved: '0.0000',
          version: 1,
        })
        .onConflictDoNothing();

      await db
        .insert(inventoryLedger)
        .values({
          id: entry.ledgerId,
          organisationId: SEED_IDS.orgs.lakshmi,
          storeId: entry.storeId,
          productId,
          batchId: entry.batchId,
          eventType: 'OPENING_STOCK',
          quantityDelta: entry.qty,
          unitCostMinor: item.costPriceMinor,
          referenceType: 'RECONCILIATION',
          referenceId: entry.batchId,
          actorId: SEED_IDS.users.owner,
          reason: 'Initial M1 seed opening stock',
        })
        .onConflictDoNothing();
    }
  }

  // Isolation org product + stock
  const cornerProdId = uuidAt('70000000', 101);
  const cornerBatchId = uuidAt('72000000', 101);
  await db
    .insert(products)
    .values({
      id: cornerProdId,
      organisationId: SEED_IDS.orgs.corner,
      categoryId: SEED_IDS.categories.cornerStaples,
      name: 'Corner Special Rice',
      sku: 'CRN-RICE-01',
      barcode: '8909000000011',
      baseUnit: 'kg',
      allowFractional: true,
      trackExpiry: false,
      costPriceMinor: 5000,
      sellingPriceMinor: 6200,
      taxRateBps: 500,
      reorderLevel: '10.0000',
    })
    .onConflictDoNothing();

  await db
    .insert(productBatches)
    .values({
      id: cornerBatchId,
      organisationId: SEED_IDS.orgs.corner,
      storeId: SEED_IDS.stores.cornerMain,
      productId: cornerProdId,
      batchNumber: 'OPEN-CRN-1',
      quantity: '25.0000',
      unitCostMinor: 5000,
    })
    .onConflictDoNothing();

  await db
    .insert(stockBalances)
    .values({
      id: uuidAt('73000000', 101),
      organisationId: SEED_IDS.orgs.corner,
      storeId: SEED_IDS.stores.cornerMain,
      productId: cornerProdId,
      quantityOnHand: '25.0000',
      quantityReserved: '0.0000',
      version: 1,
    })
    .onConflictDoNothing();

  await db
    .insert(inventoryLedger)
    .values({
      id: uuidAt('74000000', 101),
      organisationId: SEED_IDS.orgs.corner,
      storeId: SEED_IDS.stores.cornerMain,
      productId: cornerProdId,
      batchId: cornerBatchId,
      eventType: 'OPENING_STOCK',
      quantityDelta: '25.0000',
      unitCostMinor: 5000,
      referenceType: 'RECONCILIATION',
      referenceId: cornerBatchId,
      actorId: SEED_IDS.users.cornerOwner,
      reason: 'Initial M1 seed opening stock',
    })
    .onConflictDoNothing();

  await db
    .insert(customers)
    .values([
      {
        id: SEED_IDS.customers.ramesh,
        organisationId: SEED_IDS.orgs.lakshmi,
        name: 'Ramesh Sharma',
        phone: '+919900011111',
        address: '21 Temple Street, Bengaluru',
        creditLimitMinor: 500_000,
        currentBalanceMinor: 0,
      },
      {
        id: SEED_IDS.customers.sunita,
        organisationId: SEED_IDS.orgs.lakshmi,
        name: 'Sunita Verma',
        phone: '+919900022222',
        address: '8 Cross Road, Bengaluru',
        creditLimitMinor: 300_000,
        currentBalanceMinor: 0,
      },
    ])
    .onConflictDoNothing();
}

export async function runSeed(): Promise<void> {
  loadDotEnvFile();
  const env = loadEnv();
  if (env.NODE_ENV === 'production') {
    throw new Error('Refusing to run db:seed when NODE_ENV === "production".');
  }

  const dsn = env.DATABASE_MIGRATE_URL ?? env.DATABASE_URL;
  const { pool, db } = createDbClient(dsn, 4);
  try {
    await seedDatabase(db);
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('seed.ts')) {
  await runSeed();
  console.log('Seed completed successfully.');
}
