import crypto from 'node:crypto';
import {
  calculateLineAmounts,
  ContractDomainError,
  convertToBaseUnit,
  ERROR_CODES,
  formatScaled4,
  type LineAmountsResult,
  OUTBOX_EVENT_TYPES,
  type PaymentMethod,
  type PaymentStatus,
  parseQuantity4,
  type StockAdjustmentReason,
  sumInvoiceLines,
  type SyncResolutionAction,
  type TaxMode,
} from '@kiranaos/contracts';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { type Database } from '../db/client.js';
import {
  creditEntries,
  creditPayments,
  customers,
  inventoryLedger,
  organisations,
  outboxEvents,
  productBatches,
  products,
  saleItems,
  sales,
  stockAdjustmentItems,
  stockAdjustments,
  stockBalances,
  stores,
  unitConversions,
} from '../db/schema/index.js';
import { AppError } from './errors.js';
import { type DbTx } from './idempotency.js';

export interface StockLockKey {
  storeId: string;
  productId: string;
}

export interface BatchCandidate {
  id: string;
  quantity: string;
  unitCostMinor: number;
  expiresAt: string | null;
  receivedAt: Date | string;
}

export interface BatchAllocation {
  batchId: string;
  quantityScaled4: bigint;
  quantityFormatted: string;
  unitCostMinor: number;
  expiresAt: string | null;
}

export interface BatchSelectionResult {
  allocations: BatchAllocation[];
  allocatedScaled4: bigint;
  deficitScaled4: bigint;
  availableSellableScaled4: bigint;
  expiredExcludedScaled4: bigint;
}

export class StockConflictError extends AppError {
  readonly conflict: {
    code: typeof ERROR_CODES.INSUFFICIENT_STOCK;
    message: string;
    expected: Record<string, unknown>;
    actual: Record<string, unknown>;
    suggestedResolutions: SyncResolutionAction[];
  };

  constructor(params: {
    productId: string;
    requestedFormatted: string;
    availableFormatted: string;
    expiredExcludedFormatted: string;
    balanceVersion: number;
  }) {
    const message = `Only ${params.availableFormatted} sellable units remain for ${params.productId} (requested ${params.requestedFormatted}).`;
    const details = {
      productId: params.productId,
      requested: params.requestedFormatted,
      available: params.availableFormatted,
      expiredExcluded: params.expiredExcludedFormatted,
      balanceVersion: params.balanceVersion,
    };
    super(409, ERROR_CODES.INSUFFICIENT_STOCK, message, details);
    this.conflict = {
      code: ERROR_CODES.INSUFFICIENT_STOCK,
      message,
      expected: {
        productId: params.productId,
        requestedQty: params.requestedFormatted,
        expectedAvailableMin: params.requestedFormatted,
      },
      actual: {
        productId: params.productId,
        availableSellableQty: params.availableFormatted,
        expiredExcludedQty: params.expiredExcludedFormatted,
        balanceVersion: params.balanceVersion,
      },
      suggestedResolutions: ['ADJUST_QTY', 'PARTIAL', 'VOID', 'OVERRIDE'],
    };
  }
}

export class CreditLimitConflictError extends AppError {
  readonly conflict: {
    code: typeof ERROR_CODES.CREDIT_LIMIT_EXCEEDED;
    message: string;
    expected: Record<string, unknown>;
    actual: Record<string, unknown>;
    suggestedResolutions: SyncResolutionAction[];
  };

  constructor(params: {
    customerId: string;
    creditRequestedMinor: number;
    creditLimitMinor: number;
    currentBalanceMinor: number;
  }) {
    const availableCreditMinor = Math.max(0, params.creditLimitMinor - params.currentBalanceMinor);
    const message = `Credit limit exceeded for customer ${params.customerId}: requested ${params.creditRequestedMinor}, available ${availableCreditMinor}.`;
    super(409, ERROR_CODES.CREDIT_LIMIT_EXCEEDED, message, {
      customerId: params.customerId,
      creditRequestedMinor: params.creditRequestedMinor,
      creditLimitMinor: params.creditLimitMinor,
      currentBalanceMinor: params.currentBalanceMinor,
      availableCreditMinor,
    });
    this.conflict = {
      code: ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
      message,
      expected: {
        customerId: params.customerId,
        creditRequestedMinor: params.creditRequestedMinor,
      },
      actual: {
        customerId: params.customerId,
        creditLimitMinor: params.creditLimitMinor,
        currentBalanceMinor: params.currentBalanceMinor,
        availableCreditMinor,
      },
      suggestedResolutions: ['ADJUST_QTY', 'PARTIAL', 'VOID', 'OVERRIDE'],
    };
  }
}

export function extractPgCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const e = err as { code?: string; cause?: { code?: string } };
  return e.cause?.code ?? e.code;
}

/**
 * Deduplicates and deterministically orders `(storeId, productId)` lock targets
 * ascending to prevent AB-BA deadlocks across concurrent sales, transfers, and adjustments.
 */
export function sortStockLockKeys(keys: readonly StockLockKey[]): StockLockKey[] {
  const seen = new Set<string>();
  const unique: StockLockKey[] = [];
  for (const key of keys) {
    const composite = `${key.storeId}:${key.productId}`;
    if (!seen.has(composite)) {
      seen.add(composite);
      unique.push({ storeId: key.storeId, productId: key.productId });
    }
  }
  unique.sort((a, b) => {
    if (a.storeId !== b.storeId) return a.storeId < b.storeId ? -1 : 1;
    if (a.productId !== b.productId) return a.productId < b.productId ? -1 : 1;
    return 0;
  });
  return unique;
}

/**
 * Selects batches in FEFO (`trackExpiry=true`) or FIFO (`trackExpiry=false`) order,
 * excluding batches expired on or before `storeLocalDate` unless `allowExpiredOverride=true`.
 */
export function selectFefoOrFifoBatches(
  batches: readonly BatchCandidate[],
  neededBaseScaled4: bigint,
  options: {
    trackExpiry: boolean;
    storeLocalDate: string;
    allowExpiredOverride?: boolean;
  },
): BatchSelectionResult {
  let expiredExcludedScaled4 = 0n;
  let availableSellableScaled4 = 0n;
  const eligible: Array<BatchCandidate & { qtyScaled4: bigint }> = [];

  for (const batch of batches) {
    const qtyScaled4 = parseQuantity4(batch.quantity, { allowZero: true });
    if (qtyScaled4 <= 0n) continue;

    if (
      options.trackExpiry &&
      !options.allowExpiredOverride &&
      batch.expiresAt !== null &&
      batch.expiresAt <= options.storeLocalDate
    ) {
      expiredExcludedScaled4 += qtyScaled4;
      continue;
    }

    availableSellableScaled4 += qtyScaled4;
    eligible.push({ ...batch, qtyScaled4 });
  }

  eligible.sort((a, b) => {
    if (options.trackExpiry) {
      if (a.expiresAt !== b.expiresAt) {
        if (a.expiresAt === null) return 1;
        if (b.expiresAt === null) return -1;
        return a.expiresAt < b.expiresAt ? -1 : 1;
      }
    }
    const aTime = new Date(a.receivedAt).getTime();
    const bTime = new Date(b.receivedAt).getTime();
    if (aTime !== bTime) return aTime - bTime;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const allocations: BatchAllocation[] = [];
  let remaining = neededBaseScaled4;

  for (const batch of eligible) {
    if (remaining <= 0n) break;
    const take = batch.qtyScaled4 < remaining ? batch.qtyScaled4 : remaining;
    allocations.push({
      batchId: batch.id,
      quantityScaled4: take,
      quantityFormatted: formatScaled4(take),
      unitCostMinor: batch.unitCostMinor,
      expiresAt: batch.expiresAt,
    });
    remaining -= take;
  }

  const allocatedScaled4 = neededBaseScaled4 - remaining;
  return {
    allocations,
    allocatedScaled4,
    deficitScaled4: remaining,
    availableSellableScaled4,
    expiredExcludedScaled4,
  };
}

export async function withRetryableLockTx<T>(
  db: Database,
  fn: (tx: DbTx) => Promise<T>,
  maxRetries = 2,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout = '3000ms'`);
        await tx.execute(sql`SET LOCAL statement_timeout = '5000ms'`);
        return fn(tx);
      });
    } catch (err) {
      const code = extractPgCode(err);
      const isRetryable = code === '55P03' || code === '40P01';
      if (isRetryable && attempt < maxRetries) {
        const jitterMs = 15 + Math.floor(Math.random() * 25);
        await new Promise((resolve) => setTimeout(resolve, jitterMs));
        continue;
      }
      if (isRetryable) {
        throw new AppError(
          409,
          ERROR_CODES.RETRYABLE_LOCK_CONFLICT,
          'Concurrent lock contention; please retry.',
        );
      }
      throw err;
    }
  }
}

export async function getStoreLocalDate(tx: DbTx, timezone: string): Promise<string> {
  const res = await tx.execute(sql`SELECT (NOW() AT TIME ZONE ${timezone})::date::text AS d`);
  return (res.rows[0] as { d: string }).d;
}

export async function lockStockAndBatches(
  tx: DbTx,
  organisationId: string,
  rawKeys: readonly StockLockKey[],
) {
  const keys = sortStockLockKeys(rawKeys);
  const balanceMap = new Map<string, typeof stockBalances.$inferSelect>();
  const batchMap = new Map<string, (typeof productBatches.$inferSelect)[]>();

  if (keys.length === 0) {
    return { balanceMap, batchMap };
  }

  for (const k of keys) {
    await tx
      .insert(stockBalances)
      .values({
        organisationId,
        storeId: k.storeId,
        productId: k.productId,
        quantityOnHand: '0.0000',
        quantityReserved: '0.0000',
        version: 1,
      })
      .onConflictDoNothing({
        target: [stockBalances.storeId, stockBalances.productId],
      });
  }

  const tupleSql = sql.join(
    keys.map((k) => sql`(${k.storeId}::uuid, ${k.productId}::uuid)`),
    sql`, `,
  );

  const lockedBalances = await tx.execute(sql`
    SELECT id, organisation_id, store_id, product_id, quantity_on_hand, quantity_reserved, version, updated_at
    FROM stock_balances
    WHERE organisation_id = ${organisationId}::uuid
      AND (store_id, product_id) IN (${tupleSql})
    ORDER BY store_id ASC, product_id ASC
    FOR UPDATE
  `);

  for (const row of lockedBalances.rows as Record<string, unknown>[]) {
    const mapped: typeof stockBalances.$inferSelect = {
      id: String(row.id),
      organisationId: String(row.organisation_id),
      storeId: String(row.store_id),
      productId: String(row.product_id),
      quantityOnHand: String(row.quantity_on_hand),
      quantityReserved: String(row.quantity_reserved),
      version: Number(row.version),
      updatedAt: new Date(String(row.updated_at)),
    };
    balanceMap.set(`${mapped.storeId}:${mapped.productId}`, mapped);
  }

  const lockedBatches = await tx.execute(sql`
    SELECT id, organisation_id, store_id, product_id, batch_number, quantity, unit_cost_minor,
           expires_at, received_at, source_receipt_item_id, created_at, updated_at
    FROM product_batches
    WHERE organisation_id = ${organisationId}::uuid
      AND (store_id, product_id) IN (${tupleSql})
    ORDER BY store_id ASC, product_id ASC, expires_at ASC NULLS LAST, received_at ASC, id ASC
    FOR UPDATE
  `);

  for (const row of lockedBatches.rows as Record<string, unknown>[]) {
    const mapped: typeof productBatches.$inferSelect = {
      id: String(row.id),
      organisationId: String(row.organisation_id),
      storeId: String(row.store_id),
      productId: String(row.product_id),
      batchNumber: String(row.batch_number),
      quantity: String(row.quantity),
      unitCostMinor: Number(row.unit_cost_minor),
      expiresAt: row.expires_at ? String(row.expires_at).slice(0, 10) : null,
      receivedAt: new Date(String(row.received_at)),
      sourceReceiptItemId: row.source_receipt_item_id ? String(row.source_receipt_item_id) : null,
      createdAt: new Date(String(row.created_at)),
      updatedAt: new Date(String(row.updated_at)),
    };
    const key = `${mapped.storeId}:${mapped.productId}`;
    const list = batchMap.get(key) ?? [];
    list.push(mapped);
    batchMap.set(key, list);
  }

  return { balanceMap, batchMap };
}

export async function convertInputQuantity(
  tx: DbTx | Database,
  organisationId: string,
  product: { id: string; baseUnit: string; allowFractional: boolean },
  inputUnit: string,
  inputQuantity: string,
): Promise<{ baseScaled4: bigint; baseFormatted: string }> {
  let factorToBase = '1.000000';
  if (inputUnit !== product.baseUnit) {
    const [conv] = await tx
      .select({ factorToBase: unitConversions.factorToBase })
      .from(unitConversions)
      .where(
        and(
          eq(unitConversions.organisationId, organisationId),
          eq(unitConversions.productId, product.id),
          eq(unitConversions.unitCode, inputUnit),
        ),
      )
      .limit(1);

    if (!conv) {
      throw new AppError(
        422,
        ERROR_CODES.INVALID_UNIT_CONVERSION,
        `Unknown unit "${inputUnit}" for product ${product.id}.`,
      );
    }
    factorToBase = conv.factorToBase;
  }

  try {
    return convertToBaseUnit({
      inputQuantity,
      factorToBase,
      allowFractional: product.allowFractional,
    });
  } catch (err) {
    if (err instanceof ContractDomainError) {
      throw new AppError(422, ERROR_CODES.INVALID_UNIT_CONVERSION, err.message);
    }
    throw err;
  }
}

export function generateDocNumber(prefix: string): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 8) || 'DOC';
  const ts = Date.now().toString(36).toUpperCase();
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return `${cleanPrefix}-${ts}-${rand}`.slice(0, 32);
}

function splitLineAmountsAcrossSlices(
  full: LineAmountsResult,
  slices: readonly { quantityScaled4: bigint }[],
  totalQtyScaled4: bigint,
  taxMode: TaxMode,
): Array<{ discountMinor: number; taxMinor: number; lineTotalMinor: number }> {
  if (slices.length === 1) {
    return [
      {
        discountMinor: Number(full.discountMinor),
        taxMinor: Number(full.taxMinor),
        lineTotalMinor: Number(full.lineTotalMinor),
      },
    ];
  }

  let remDiscount = full.discountMinor;
  let remTax = full.taxMinor;
  let remGross = full.grossMinor;
  const result: Array<{ discountMinor: number; taxMinor: number; lineTotalMinor: number }> = [];

  for (let i = 0; i < slices.length; i++) {
    const isLast = i === slices.length - 1;
    const qty = slices[i]!.quantityScaled4;
    const sliceGross = isLast ? remGross : (full.grossMinor * qty) / totalQtyScaled4;
    const sliceDiscount = isLast ? remDiscount : (full.discountMinor * qty) / totalQtyScaled4;
    const sliceTax = isLast ? remTax : (full.taxMinor * qty) / totalQtyScaled4;
    remGross -= sliceGross;
    remDiscount -= sliceDiscount;
    remTax -= sliceTax;

    const discountedBase = sliceGross - sliceDiscount;
    const sliceLineTotal = taxMode === 'EXCLUSIVE' ? discountedBase + sliceTax : discountedBase;
    result.push({
      discountMinor: Number(sliceDiscount),
      taxMinor: Number(sliceTax),
      lineTotalMinor: Number(sliceLineTotal),
    });
  }

  return result;
}

export interface ExecuteSaleItemInput {
  productId: string;
  inputUnit: string;
  inputQuantity: string;
  discountMinor?: number;
}

export interface ExecuteSaleResult {
  saleId: string;
  receiptNumber: string;
  currency: string;
  taxMode: TaxMode;
  subtotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  totalAmountMinor: number;
  amountPaidMinor: number;
  amountCreditMinor: number;
  paymentStatus: PaymentStatus;
  customerBalanceAfterMinor: number | null;
  items: Array<{
    productId: string;
    batchId: string | null;
    quantity: string;
    unitPriceMinor: number;
    discountMinor: number;
    taxMinor: number;
    lineTotalMinor: number;
  }>;
  createdAt: string;
}

export async function executeSaleInTx(
  tx: DbTx,
  params: {
    organisationId: string;
    storeId: string;
    actorId: string;
    customerId: string | null;
    paymentMethod: PaymentMethod;
    amountPaidMinor: number;
    items: readonly ExecuteSaleItemInput[];
    commandId?: string | null;
    offlineCreatedAt?: Date | null;
    overrideBy?: string | null;
    overrideReason?: string | null;
    allowExpiredOverride?: boolean;
    canApplyDiscount: boolean;
  },
): Promise<ExecuteSaleResult> {
  const [org] = await tx
    .select()
    .from(organisations)
    .where(eq(organisations.id, params.organisationId))
    .limit(1);
  if (!org) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Organisation not found.');
  }

  const [store] = await tx
    .select()
    .from(stores)
    .where(
      and(
        eq(stores.organisationId, params.organisationId),
        eq(stores.id, params.storeId),
        isNull(stores.deletedAt),
      ),
    )
    .limit(1);
  if (!store) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Store not found.');
  }

  for (const item of params.items) {
    if ((item.discountMinor ?? 0) > 0 && !params.canApplyDiscount) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Only OWNER or MANAGER can apply line discounts.',
      );
    }
  }

  const productIds = Array.from(new Set(params.items.map((i) => i.productId)));
  const productRows = await tx
    .select()
    .from(products)
    .where(
      and(
        eq(products.organisationId, params.organisationId),
        inArray(products.id, productIds),
        isNull(products.deletedAt),
      ),
    );
  const productMap = new Map(productRows.map((p) => [p.id, p]));

  for (const pid of productIds) {
    const prod = productMap.get(pid);
    if (!prod) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `Product ${pid} does not exist.`);
    }
    if (!prod.active) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `Product ${pid} is inactive.`);
    }
  }

  const taxMode = org.taxMode as TaxMode;
  const storeLocalDate = await getStoreLocalDate(tx, store.timezone || org.timezone);

  // Convert quantities and aggregate required quantity per product before locking
  const convertedItems: Array<{
    input: ExecuteSaleItemInput;
    product: typeof products.$inferSelect;
    baseScaled4: bigint;
    baseFormatted: string;
    lineAmounts: LineAmountsResult;
  }> = [];
  const totalNeededByProduct = new Map<string, bigint>();

  for (const item of params.items) {
    const prod = productMap.get(item.productId)!;
    const converted = await convertInputQuantity(
      tx,
      params.organisationId,
      prod,
      item.inputUnit,
      item.inputQuantity,
    );
    let lineAmounts: LineAmountsResult;
    try {
      lineAmounts = calculateLineAmounts({
        unitPriceMinor: BigInt(prod.sellingPriceMinor),
        qtyBaseScaled4: converted.baseScaled4,
        discountMinor: BigInt(item.discountMinor ?? 0),
        taxRateBps: prod.taxRateBps,
        taxMode,
      });
    } catch (err) {
      if (err instanceof ContractDomainError) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, err.message);
      }
      throw err;
    }

    convertedItems.push({
      input: item,
      product: prod,
      baseScaled4: converted.baseScaled4,
      baseFormatted: converted.baseFormatted,
      lineAmounts,
    });
    totalNeededByProduct.set(
      prod.id,
      (totalNeededByProduct.get(prod.id) ?? 0n) + converted.baseScaled4,
    );
  }

  // Deterministic lock order: 1. stock_balances -> 2. product_batches -> 3. customers
  const lockKeys = productIds.map((productId) => ({ storeId: store.id, productId }));
  const { balanceMap, batchMap } = await lockStockAndBatches(tx, params.organisationId, lockKeys);

  // Track in-memory remaining batch quantities across multiple line items of same product in one sale
  const batchRemainingMap = new Map<string, bigint>();
  for (const [, list] of batchMap) {
    for (const b of list) {
      batchRemainingMap.set(b.id, parseQuantity4(b.quantity, { allowZero: true }));
    }
  }

  // Check aggregate per-product availability first for deterministic conflict reporting
  for (const [productId, neededScaled4] of totalNeededByProduct) {
    const bal = balanceMap.get(`${store.id}:${productId}`)!;
    const onHand = parseQuantity4(bal.quantityOnHand, { allowZero: true });
    const reserved = parseQuantity4(bal.quantityReserved, { allowZero: true });
    const netBalanceSellable = onHand - reserved;
    const prod = productMap.get(productId)!;
    const batches = batchMap.get(`${store.id}:${productId}`) ?? [];

    const checkSel = selectFefoOrFifoBatches(batches, neededScaled4, {
      trackExpiry: prod.trackExpiry,
      storeLocalDate,
      allowExpiredOverride: params.allowExpiredOverride,
    });

    const effectiveAvailable =
      netBalanceSellable < checkSel.availableSellableScaled4
        ? netBalanceSellable < 0n
          ? 0n
          : netBalanceSellable
        : checkSel.availableSellableScaled4;

    if (!store.allowNegativeStock && effectiveAvailable < neededScaled4) {
      throw new StockConflictError({
        productId,
        requestedFormatted: formatScaled4(neededScaled4),
        availableFormatted: formatScaled4(effectiveAvailable),
        expiredExcludedFormatted: formatScaled4(checkSel.expiredExcludedScaled4),
        balanceVersion: bal.version,
      });
    }
  }

  // Compute invoice totals from authoritative server line calculations
  const invoiceTotals = sumInvoiceLines(
    convertedItems.map((c) => c.lineAmounts),
    taxMode,
  );
  const totalAmountMinor = invoiceTotals.totalAmountMinor;

  let paidMinor: bigint;
  let creditMinor: bigint;
  let paymentStatus: PaymentStatus;

  if (params.paymentMethod === 'CASH' || params.paymentMethod === 'DIGITAL_MOCK') {
    paidMinor = totalAmountMinor;
    creditMinor = 0n;
    paymentStatus = 'PAID';
  } else if (params.paymentMethod === 'CREDIT') {
    if (!params.customerId) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'customerId is required for CREDIT sales.',
      );
    }
    paidMinor = 0n;
    creditMinor = totalAmountMinor;
    paymentStatus = totalAmountMinor === 0n ? 'PAID' : 'UNPAID';
  } else {
    // SPLIT
    if (!params.customerId) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'customerId is required for SPLIT sales.',
      );
    }
    paidMinor = BigInt(params.amountPaidMinor);
    if (paidMinor > totalAmountMinor) {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'amountPaidMinor cannot exceed totalAmountMinor.',
      );
    }
    creditMinor = totalAmountMinor - paidMinor;
    paymentStatus = creditMinor === 0n ? 'PAID' : paidMinor === 0n ? 'UNPAID' : 'PARTIAL';
  }

  // Lock customer row LAST (after stock_balances & product_batches) if customerId is provided
  let customerRow: typeof customers.$inferSelect | null = null;
  if (params.customerId) {
    const [lockedCustomer] = await tx
      .select()
      .from(customers)
      .where(
        and(
          eq(customers.organisationId, params.organisationId),
          eq(customers.id, params.customerId),
          isNull(customers.deletedAt),
        ),
      )
      .for('update')
      .limit(1);

    if (!lockedCustomer) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Customer not found.');
    }
    customerRow = lockedCustomer;

    if (creditMinor > 0n) {
      const nextBalance = BigInt(customerRow.currentBalanceMinor) + creditMinor;
      if (
        nextBalance > BigInt(customerRow.creditLimitMinor) &&
        !(params.overrideBy && params.overrideReason)
      ) {
        throw new CreditLimitConflictError({
          customerId: customerRow.id,
          creditRequestedMinor: Number(creditMinor),
          creditLimitMinor: customerRow.creditLimitMinor,
          currentBalanceMinor: customerRow.currentBalanceMinor,
        });
      }
    }
  }

  // Allocate batches per line and mutate batch + balance + ledger
  const receiptNumber = generateDocNumber(store.code);
  const [insertedSale] = await tx
    .insert(sales)
    .values({
      organisationId: params.organisationId,
      storeId: store.id,
      receiptNumber,
      cashierId: params.actorId,
      customerId: customerRow?.id ?? null,
      status: 'COMPLETED',
      paymentMethod: params.paymentMethod,
      paymentStatus,
      currency: org.currency,
      subtotalMinor: Number(invoiceTotals.subtotalMinor),
      discountMinor: Number(invoiceTotals.discountMinor),
      taxMinor: Number(invoiceTotals.taxMinor),
      totalAmountMinor: Number(totalAmountMinor),
      amountPaidMinor: Number(paidMinor),
      amountCreditMinor: Number(creditMinor),
      taxMode,
      commandId: params.commandId ?? null,
      offlineCreatedAt: params.offlineCreatedAt ?? null,
      overrideBy: params.overrideBy ?? null,
      overrideReason: params.overrideReason ?? null,
    })
    .returning();

  const saleRow = insertedSale!;
  const responseItems: ExecuteSaleResult['items'] = [];

  for (const line of convertedItems) {
    const key = `${store.id}:${line.product.id}`;
    const batches = (batchMap.get(key) ?? []).map((b) => ({
      ...b,
      quantity: formatScaled4(batchRemainingMap.get(b.id) ?? 0n),
    }));

    const selection = selectFefoOrFifoBatches(batches, line.baseScaled4, {
      trackExpiry: line.product.trackExpiry,
      storeLocalDate,
      allowExpiredOverride: params.allowExpiredOverride,
    });

    const slices: Array<{
      batchId: string | null;
      quantityScaled4: bigint;
      quantityFormatted: string;
      unitCostMinor: number;
      reason: string | null;
    }> = selection.allocations.map((a) => ({
      batchId: a.batchId,
      quantityScaled4: a.quantityScaled4,
      quantityFormatted: a.quantityFormatted,
      unitCostMinor: a.unitCostMinor,
      reason: null,
    }));

    if (selection.deficitScaled4 > 0n) {
      if (!store.allowNegativeStock) {
        const bal = balanceMap.get(key)!;
        throw new StockConflictError({
          productId: line.product.id,
          requestedFormatted: line.baseFormatted,
          availableFormatted: formatScaled4(selection.availableSellableScaled4),
          expiredExcludedFormatted: formatScaled4(selection.expiredExcludedScaled4),
          balanceVersion: bal.version,
        });
      }
      slices.push({
        batchId: null,
        quantityScaled4: selection.deficitScaled4,
        quantityFormatted: formatScaled4(selection.deficitScaled4),
        unitCostMinor: line.product.costPriceMinor,
        reason: 'BACKORDER_DEFICIT',
      });
    }

    const splitAmounts = splitLineAmountsAcrossSlices(
      line.lineAmounts,
      slices,
      line.baseScaled4,
      taxMode,
    );

    for (let i = 0; i < slices.length; i++) {
      const slice = slices[i]!;
      const amounts = splitAmounts[i]!;

      if (slice.batchId) {
        const prevQty = batchRemainingMap.get(slice.batchId) ?? 0n;
        const nextBatchQty = prevQty - slice.quantityScaled4;
        batchRemainingMap.set(slice.batchId, nextBatchQty);

        await tx
          .update(productBatches)
          .set({ quantity: formatScaled4(nextBatchQty) })
          .where(eq(productBatches.id, slice.batchId));
      }

      const [createdItem] = await tx
        .insert(saleItems)
        .values({
          organisationId: params.organisationId,
          saleId: saleRow.id,
          productId: line.product.id,
          batchId: slice.batchId,
          inputUnit: slices.length === 1 ? line.input.inputUnit : line.product.baseUnit,
          inputQuantity:
            slices.length === 1
              ? formatScaled4(parseQuantity4(line.input.inputQuantity))
              : slice.quantityFormatted,
          quantity: slice.quantityFormatted,
          unitPriceMinor: line.product.sellingPriceMinor,
          discountMinor: amounts.discountMinor,
          taxRateBps: line.product.taxRateBps,
          taxMinor: amounts.taxMinor,
          lineTotalMinor: amounts.lineTotalMinor,
        })
        .returning();

      await tx.insert(inventoryLedger).values({
        organisationId: params.organisationId,
        storeId: store.id,
        productId: line.product.id,
        batchId: slice.batchId,
        eventType: params.allowExpiredOverride ? 'CLEARANCE_SALE' : 'SALE',
        quantityDelta: formatScaled4(-slice.quantityScaled4),
        unitCostMinor: slice.unitCostMinor,
        referenceType: 'SALE',
        referenceId: saleRow.id,
        actorId: params.actorId,
        commandId: params.commandId ?? null,
        reason: slice.reason,
      });

      responseItems.push({
        productId: createdItem!.productId,
        batchId: createdItem!.batchId,
        quantity: createdItem!.quantity,
        unitPriceMinor: createdItem!.unitPriceMinor,
        discountMinor: createdItem!.discountMinor,
        taxMinor: createdItem!.taxMinor,
        lineTotalMinor: createdItem!.lineTotalMinor,
      });
    }
  }

  // Update stock_balances once per product
  for (const [productId, deltaUsed] of totalNeededByProduct) {
    const key = `${store.id}:${productId}`;
    const bal = balanceMap.get(key)!;
    const prevOnHand = parseQuantity4(bal.quantityOnHand, { allowZero: true });
    const nextOnHand = prevOnHand - deltaUsed;
    await tx
      .update(stockBalances)
      .set({
        quantityOnHand: formatScaled4(nextOnHand),
        version: bal.version + 1,
      })
      .where(eq(stockBalances.id, bal.id));
  }

  let customerBalanceAfterMinor: number | null = customerRow ? customerRow.currentBalanceMinor : null;
  if (customerRow && creditMinor > 0n) {
    const nextBal = Number(BigInt(customerRow.currentBalanceMinor) + creditMinor);
    await tx
      .update(customers)
      .set({ currentBalanceMinor: nextBal })
      .where(eq(customers.id, customerRow.id));

    await tx.insert(creditEntries).values({
      organisationId: params.organisationId,
      customerId: customerRow.id,
      storeId: store.id,
      saleId: saleRow.id,
      type: 'SALE_DEBIT',
      amountMinor: Number(creditMinor),
      balanceAfterMinor: nextBal,
      actorId: params.actorId,
      notes: `Sale ${saleRow.receiptNumber}`,
    });
    customerBalanceAfterMinor = nextBal;
  }

  await tx.insert(outboxEvents).values({
    organisationId: params.organisationId,
    storeId: store.id,
    eventType: OUTBOX_EVENT_TYPES.SALE_COMPLETED,
    aggregateType: 'SALE',
    aggregateId: saleRow.id,
    payloadJson: {
      saleId: saleRow.id,
      storeId: store.id,
      receiptNumber: saleRow.receiptNumber,
      totalAmountMinor: saleRow.totalAmountMinor,
      paymentMethod: saleRow.paymentMethod,
      customerId: saleRow.customerId,
    },
  });

  return {
    saleId: saleRow.id,
    receiptNumber: saleRow.receiptNumber,
    currency: saleRow.currency,
    taxMode,
    subtotalMinor: saleRow.subtotalMinor,
    discountMinor: saleRow.discountMinor,
    taxMinor: saleRow.taxMinor,
    totalAmountMinor: saleRow.totalAmountMinor,
    amountPaidMinor: saleRow.amountPaidMinor,
    amountCreditMinor: saleRow.amountCreditMinor,
    paymentStatus: saleRow.paymentStatus as PaymentStatus,
    customerBalanceAfterMinor,
    items: responseItems,
    createdAt: saleRow.createdAt.toISOString(),
  };
}

export interface ExecuteCreditPaymentResult {
  paymentId: string;
  creditEntryId: string;
  customerId: string;
  currency: string;
  amountMinor: number;
  balanceAfterMinor: number;
}

export async function executeCreditPaymentInTx(
  tx: DbTx,
  params: {
    organisationId: string;
    storeId: string;
    customerId: string;
    actorId: string;
    amountMinor: number;
    method: 'CASH' | 'DIGITAL_MOCK';
    referenceNote?: string | null;
    commandId?: string | null;
  },
): Promise<ExecuteCreditPaymentResult> {
  const [org] = await tx
    .select({ currency: organisations.currency })
    .from(organisations)
    .where(eq(organisations.id, params.organisationId))
    .limit(1);
  if (!org) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Organisation not found.');
  }

  const [store] = await tx
    .select({ id: stores.id })
    .from(stores)
    .where(
      and(
        eq(stores.organisationId, params.organisationId),
        eq(stores.id, params.storeId),
        isNull(stores.deletedAt),
      ),
    )
    .limit(1);
  if (!store) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Store not found.');
  }

  const [customer] = await tx
    .select()
    .from(customers)
    .where(
      and(
        eq(customers.organisationId, params.organisationId),
        eq(customers.id, params.customerId),
        isNull(customers.deletedAt),
      ),
    )
    .for('update')
    .limit(1);

  if (!customer) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Customer not found.');
  }

  const balanceAfterMinor = customer.currentBalanceMinor - params.amountMinor;

  const [payment] = await tx
    .insert(creditPayments)
    .values({
      organisationId: params.organisationId,
      storeId: store.id,
      customerId: customer.id,
      amountMinor: params.amountMinor,
      method: params.method,
      referenceNote: params.referenceNote ?? null,
      receivedBy: params.actorId,
      commandId: params.commandId ?? null,
    })
    .returning();

  const [entry] = await tx
    .insert(creditEntries)
    .values({
      organisationId: params.organisationId,
      customerId: customer.id,
      storeId: store.id,
      paymentId: payment!.id,
      type: 'REPAYMENT',
      amountMinor: -params.amountMinor,
      balanceAfterMinor,
      actorId: params.actorId,
      notes: params.referenceNote ?? `Credit repayment (${params.method})`,
    })
    .returning();

  await tx
    .update(customers)
    .set({ currentBalanceMinor: balanceAfterMinor })
    .where(eq(customers.id, customer.id));

  await tx.insert(outboxEvents).values({
    organisationId: params.organisationId,
    storeId: store.id,
    eventType: OUTBOX_EVENT_TYPES.CREDIT_REPAYMENT_RECORDED,
    aggregateType: 'CUSTOMER',
    aggregateId: customer.id,
    payloadJson: {
      paymentId: payment!.id,
      customerId: customer.id,
      amountMinor: params.amountMinor,
      balanceAfterMinor,
    },
  });

  return {
    paymentId: payment!.id,
    creditEntryId: entry!.id,
    customerId: customer.id,
    currency: org.currency,
    amountMinor: params.amountMinor,
    balanceAfterMinor,
  };
}

export interface ExecuteStockAdjustmentInputItem {
  productId: string;
  batchId?: string | null;
  quantityDelta?: string;
  countedQuantity?: string;
}

export async function executeStockAdjustmentInTx(
  tx: DbTx,
  params: {
    organisationId: string;
    storeId: string;
    actorId: string;
    reasonCode: StockAdjustmentReason;
    notes?: string | null;
    items: readonly ExecuteStockAdjustmentInputItem[];
    commandId?: string | null;
  },
) {
  const [store] = await tx
    .select()
    .from(stores)
    .where(
      and(
        eq(stores.organisationId, params.organisationId),
        eq(stores.id, params.storeId),
        isNull(stores.deletedAt),
      ),
    )
    .limit(1);
  if (!store) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Store not found.');
  }

  const productIds = Array.from(new Set(params.items.map((i) => i.productId)));
  const productRows = await tx
    .select()
    .from(products)
    .where(
      and(
        eq(products.organisationId, params.organisationId),
        inArray(products.id, productIds),
        isNull(products.deletedAt),
      ),
    );
  const productMap = new Map(productRows.map((p) => [p.id, p]));
  for (const pid of productIds) {
    if (!productMap.has(pid)) {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, `Product ${pid} not found.`);
    }
  }

  const lockKeys = productIds.map((productId) => ({ storeId: store.id, productId }));
  const { balanceMap, batchMap } = await lockStockAndBatches(tx, params.organisationId, lockKeys);
  const storeLocalDate = await getStoreLocalDate(tx, store.timezone);

  const parsedItems = params.items.map((item) => {
    let deltaScaled4: bigint;
    if (item.quantityDelta !== undefined) {
      const trimmed = item.quantityDelta.trim();
      const isNeg = trimmed.startsWith('-');
      const absStr = isNeg ? trimmed.slice(1) : trimmed;
      const absScaled4 = parseQuantity4(absStr);
      deltaScaled4 = isNeg ? -absScaled4 : absScaled4;
    } else if (item.countedQuantity !== undefined) {
      const countedScaled4 = parseQuantity4(item.countedQuantity, { allowZero: true });
      const key = `${store.id}:${item.productId}`;
      let baseQtyScaled4: bigint;
      if (item.batchId) {
        const target = (batchMap.get(key) ?? []).find((b) => b.id === item.batchId);
        if (!target) {
          throw new AppError(
            404,
            ERROR_CODES.NOT_FOUND,
            `Batch ${item.batchId} not found for product ${item.productId}.`,
          );
        }
        baseQtyScaled4 = parseQuantity4(target.quantity, { allowZero: true });
      } else {
        const bal = balanceMap.get(key)!;
        baseQtyScaled4 = parseQuantity4(bal.quantityOnHand, { allowZero: true });
      }
      deltaScaled4 = countedScaled4 - baseQtyScaled4;
      if (deltaScaled4 === 0n) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'Counted quantity matches current stock (zero delta).',
        );
      }
    } else {
      throw new AppError(
        400,
        ERROR_CODES.VALIDATION_ERROR,
        'Either quantityDelta or countedQuantity is required.',
      );
    }
    return { ...item, deltaScaled4 };
  });

  const [adjustment] = await tx
    .insert(stockAdjustments)
    .values({
      organisationId: params.organisationId,
      storeId: store.id,
      reasonCode: params.reasonCode,
      notes: params.notes ?? null,
      status: 'COMMITTED',
      actorId: params.actorId,
      commandId: params.commandId ?? null,
    })
    .returning();

  const eventType =
    params.reasonCode === 'EXPIRY_WRITEOFF'
      ? 'EXPIRY_WRITEOFF'
      : params.reasonCode === 'OPENING_STOCK'
        ? 'OPENING_STOCK'
        : params.reasonCode === 'RECONCILIATION_REPAIR'
          ? 'RECONCILIATION_REPAIR'
          : 'ADJUSTMENT';

  const balanceRemaining = new Map<string, bigint>();
  const batchRemaining = new Map<string, bigint>();
  for (const [k, bal] of balanceMap) {
    balanceRemaining.set(k, parseQuantity4(bal.quantityOnHand, { allowZero: true }));
  }
  for (const [, list] of batchMap) {
    for (const b of list) {
      batchRemaining.set(b.id, parseQuantity4(b.quantity, { allowZero: true }));
    }
  }

  const itemsOut: Array<{
    id: string;
    productId: string;
    batchId: string | null;
    quantityDelta: string;
  }> = [];

  for (const item of parsedItems) {
    const prod = productMap.get(item.productId)!;
    const key = `${store.id}:${prod.id}`;
    const bal = balanceMap.get(key)!;
    const currentOnHand = balanceRemaining.get(key)!;
    const reserved = parseQuantity4(bal.quantityReserved, { allowZero: true });

    if (item.deltaScaled4 < 0n) {
      const deductQty = -item.deltaScaled4;
      if (!store.allowNegativeStock && currentOnHand - reserved < deductQty) {
        throw new StockConflictError({
          productId: prod.id,
          requestedFormatted: formatScaled4(deductQty),
          availableFormatted: formatScaled4(
            currentOnHand - reserved < 0n ? 0n : currentOnHand - reserved,
          ),
          expiredExcludedFormatted: '0.0000',
          balanceVersion: bal.version,
        });
      }

      if (item.batchId) {
        const list = batchMap.get(key) ?? [];
        const target = list.find((b) => b.id === item.batchId);
        if (!target) {
          throw new AppError(
            404,
            ERROR_CODES.NOT_FOUND,
            `Batch ${item.batchId} not found or empty for product ${prod.id}.`,
          );
        }
        const rem = batchRemaining.get(target.id) ?? 0n;
        if (rem < deductQty) {
          throw new StockConflictError({
            productId: prod.id,
            requestedFormatted: formatScaled4(deductQty),
            availableFormatted: formatScaled4(rem),
            expiredExcludedFormatted: '0.0000',
            balanceVersion: bal.version,
          });
        }
        const nextBatch = rem - deductQty;
        batchRemaining.set(target.id, nextBatch);
        await tx
          .update(productBatches)
          .set({ quantity: formatScaled4(nextBatch) })
          .where(eq(productBatches.id, target.id));

        const [adjItem] = await tx
          .insert(stockAdjustmentItems)
          .values({
            organisationId: params.organisationId,
            adjustmentId: adjustment!.id,
            productId: prod.id,
            batchId: target.id,
            quantityDelta: formatScaled4(item.deltaScaled4),
            countedQuantity: item.countedQuantity ?? null,
            unitCostMinor: target.unitCostMinor,
          })
          .returning();

        await tx.insert(inventoryLedger).values({
          organisationId: params.organisationId,
          storeId: store.id,
          productId: prod.id,
          batchId: target.id,
          eventType,
          quantityDelta: formatScaled4(item.deltaScaled4),
          unitCostMinor: target.unitCostMinor,
          referenceType: 'STOCK_ADJUSTMENT',
          referenceId: adjustment!.id,
          actorId: params.actorId,
          commandId: params.commandId ?? null,
          reason: params.notes ?? params.reasonCode,
        });

        itemsOut.push({
          id: adjItem!.id,
          productId: prod.id,
          batchId: target.id,
          quantityDelta: adjItem!.quantityDelta,
        });
      } else {
        const batches = (batchMap.get(key) ?? []).map((b) => ({
          ...b,
          quantity: formatScaled4(batchRemaining.get(b.id) ?? 0n),
        }));
        const selection = selectFefoOrFifoBatches(batches, deductQty, {
          trackExpiry: prod.trackExpiry,
          storeLocalDate,
          allowExpiredOverride: true,
        });

        for (const alloc of selection.allocations) {
          const prev = batchRemaining.get(alloc.batchId) ?? 0n;
          const next = prev - alloc.quantityScaled4;
          batchRemaining.set(alloc.batchId, next);
          await tx
            .update(productBatches)
            .set({ quantity: formatScaled4(next) })
            .where(eq(productBatches.id, alloc.batchId));

          const [adjItem] = await tx
            .insert(stockAdjustmentItems)
            .values({
              organisationId: params.organisationId,
              adjustmentId: adjustment!.id,
              productId: prod.id,
              batchId: alloc.batchId,
              quantityDelta: formatScaled4(-alloc.quantityScaled4),
              countedQuantity: item.countedQuantity ?? null,
              unitCostMinor: alloc.unitCostMinor,
            })
            .returning();

          await tx.insert(inventoryLedger).values({
            organisationId: params.organisationId,
            storeId: store.id,
            productId: prod.id,
            batchId: alloc.batchId,
            eventType,
            quantityDelta: formatScaled4(-alloc.quantityScaled4),
            unitCostMinor: alloc.unitCostMinor,
            referenceType: 'STOCK_ADJUSTMENT',
            referenceId: adjustment!.id,
            actorId: params.actorId,
            commandId: params.commandId ?? null,
            reason: params.notes ?? params.reasonCode,
          });

          itemsOut.push({
            id: adjItem!.id,
            productId: prod.id,
            batchId: alloc.batchId,
            quantityDelta: adjItem!.quantityDelta,
          });
        }

        if (selection.deficitScaled4 > 0n) {
          const [adjItem] = await tx
            .insert(stockAdjustmentItems)
            .values({
              organisationId: params.organisationId,
              adjustmentId: adjustment!.id,
              productId: prod.id,
              batchId: null,
              quantityDelta: formatScaled4(-selection.deficitScaled4),
              countedQuantity: item.countedQuantity ?? null,
              unitCostMinor: prod.costPriceMinor,
            })
            .returning();

          await tx.insert(inventoryLedger).values({
            organisationId: params.organisationId,
            storeId: store.id,
            productId: prod.id,
            batchId: null,
            eventType,
            quantityDelta: formatScaled4(-selection.deficitScaled4),
            unitCostMinor: prod.costPriceMinor,
            referenceType: 'STOCK_ADJUSTMENT',
            referenceId: adjustment!.id,
            actorId: params.actorId,
            commandId: params.commandId ?? null,
            reason: params.notes ?? 'BACKORDER_DEFICIT',
          });

          itemsOut.push({
            id: adjItem!.id,
            productId: prod.id,
            batchId: null,
            quantityDelta: adjItem!.quantityDelta,
          });
        }
      }
    } else {
      // Positive adjustment -> increment target batch or create adjustment batch
      let targetBatchId: string;
      if (item.batchId) {
        const [existingBatch] = await tx
          .select()
          .from(productBatches)
          .where(
            and(
              eq(productBatches.organisationId, params.organisationId),
              eq(productBatches.storeId, store.id),
              eq(productBatches.productId, prod.id),
              eq(productBatches.id, item.batchId),
            ),
          )
          .for('update')
          .limit(1);
        if (!existingBatch) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, `Batch ${item.batchId} not found.`);
        }
        const nextQty = parseQuantity4(existingBatch.quantity, { allowZero: true }) + item.deltaScaled4;
        batchRemaining.set(existingBatch.id, nextQty);
        await tx
          .update(productBatches)
          .set({ quantity: formatScaled4(nextQty) })
          .where(eq(productBatches.id, existingBatch.id));
        targetBatchId = existingBatch.id;
      } else {
        const [createdBatch] = await tx
          .insert(productBatches)
          .values({
            organisationId: params.organisationId,
            storeId: store.id,
            productId: prod.id,
            batchNumber: generateDocNumber('ADJ'),
            quantity: formatScaled4(item.deltaScaled4),
            unitCostMinor: prod.costPriceMinor,
          })
          .returning();
        targetBatchId = createdBatch!.id;
        batchRemaining.set(targetBatchId, item.deltaScaled4);
      }

      const [adjItem] = await tx
        .insert(stockAdjustmentItems)
        .values({
          organisationId: params.organisationId,
          adjustmentId: adjustment!.id,
          productId: prod.id,
          batchId: targetBatchId,
          quantityDelta: formatScaled4(item.deltaScaled4),
          countedQuantity: item.countedQuantity ?? null,
          unitCostMinor: prod.costPriceMinor,
        })
        .returning();

      await tx.insert(inventoryLedger).values({
        organisationId: params.organisationId,
        storeId: store.id,
        productId: prod.id,
        batchId: targetBatchId,
        eventType,
        quantityDelta: formatScaled4(item.deltaScaled4),
        unitCostMinor: prod.costPriceMinor,
        referenceType: 'STOCK_ADJUSTMENT',
        referenceId: adjustment!.id,
        actorId: params.actorId,
        commandId: params.commandId ?? null,
        reason: params.notes ?? params.reasonCode,
      });

      itemsOut.push({
        id: adjItem!.id,
        productId: prod.id,
        batchId: targetBatchId,
        quantityDelta: adjItem!.quantityDelta,
      });
    }

    balanceRemaining.set(key, currentOnHand + item.deltaScaled4);
  }

  for (const [key, bal] of balanceMap) {
    const nextOnHand = balanceRemaining.get(key)!;
    await tx
      .update(stockBalances)
      .set({
        quantityOnHand: formatScaled4(nextOnHand),
        version: bal.version + 1,
      })
      .where(eq(stockBalances.id, bal.id));
  }

  await tx.insert(outboxEvents).values({
    organisationId: params.organisationId,
    storeId: store.id,
    eventType: OUTBOX_EVENT_TYPES.STOCK_ADJUSTED,
    aggregateType: 'STOCK_ADJUSTMENT',
    aggregateId: adjustment!.id,
    payloadJson: {
      adjustmentId: adjustment!.id,
      storeId: store.id,
      reasonCode: params.reasonCode,
      items: itemsOut,
    },
  });

  return {
    id: adjustment!.id,
    adjustmentId: adjustment!.id,
    storeId: store.id,
    reasonCode: adjustment!.reasonCode,
    status: adjustment!.status,
    items: itemsOut,
    createdAt: adjustment!.createdAt.toISOString(),
  };
}
