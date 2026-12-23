import { type Env } from '@kiranaos/config';
import {
  CreateCategorySchema,
  CreateCustomerSchema,
  CreateProductSchema,
  CreateSupplierSchema,
  CreateUnitConversionSchema,
  CursorPageQuerySchema,
  ERROR_CODES,
  ProductQuerySchema,
  ROLE_ENUM,
  UpdateCategorySchema,
  UpdateCustomerSchema,
  UpdateProductSchema,
  UpdateSupplierSchema,
  UuidSchema,
} from '@kiranaos/contracts';
import { and, desc, eq, ilike, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database } from '../../db/client.js';
import {
  categories,
  customers,
  products,
  productSuppliers,
  stockBalances,
  suppliers,
  unitConversions,
} from '../../db/schema/index.js';
import { buildCursorPage, decodeCursor } from '../../lib/cursor.js';
import { AppError } from '../../lib/errors.js';
import {
  extractIdempotencyKey,
  runWithIdempotencyTx,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

function toSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

const LinkProductSupplierSchema = z.object({
  supplierId: UuidSchema,
  supplierSku: z.string().trim().max(64).optional(),
  lastUnitCostMinor: z.number().int().nonnegative().optional(),
  leadTimeDays: z.number().int().nonnegative().optional(),
  isPrimary: z.boolean().default(false),
});

const SearchCursorQuerySchema = CursorPageQuerySchema.extend({
  search: z.string().trim().optional(),
});

export async function registerCatalogRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

  // --- Categories ---
  app.get(
    '/categories',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const rows = await db
        .select()
        .from(categories)
        .where(and(eq(categories.organisationId, orgId), isNull(categories.deletedAt)))
        .orderBy(categories.name);
      return reply.status(200).send({ data: rows });
    },
  );

  app.post(
    '/categories',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const body = CreateCategorySchema.parse(request.body);
      const slug = body.slug ?? toSlug(body.name);
      if (slug.length < 2) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid category slug.');
      }

      if (body.parentId) {
        const [parent] = await db
          .select({ id: categories.id })
          .from(categories)
          .where(
            and(
              eq(categories.organisationId, orgId),
              eq(categories.id, body.parentId),
              isNull(categories.deletedAt),
            ),
          )
          .limit(1);
        if (!parent) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Parent category not found.');
        }
      }

      const [created] = await db
        .insert(categories)
        .values({
          organisationId: orgId,
          parentId: body.parentId ?? null,
          name: body.name,
          slug,
        })
        .returning();

      return reply.status(201).send(created);
    },
  );

  app.patch(
    '/categories/:categoryId',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { categoryId } = z.object({ categoryId: UuidSchema }).parse(request.params);
      const body = UpdateCategorySchema.parse(request.body);

      if (body.parentId) {
        if (body.parentId === categoryId) {
          throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Category cannot be its own parent.');
        }
        const [parent] = await db
          .select({ id: categories.id })
          .from(categories)
          .where(
            and(
              eq(categories.organisationId, orgId),
              eq(categories.id, body.parentId),
              isNull(categories.deletedAt),
            ),
          )
          .limit(1);
        if (!parent) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Parent category not found.');
        }
      }

      const [updated] = await db
        .update(categories)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.slug !== undefined ? { slug: body.slug } : {}),
          ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
          ...(body.active !== undefined ? { active: body.active } : {}),
        })
        .where(
          and(
            eq(categories.organisationId, orgId),
            eq(categories.id, categoryId),
            isNull(categories.deletedAt),
          ),
        )
        .returning();

      if (!updated) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Category not found.');
      }
      return reply.status(200).send(updated);
    },
  );

  // --- Suppliers ---
  app.get(
    '/suppliers',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = SearchCursorQuerySchema.parse(request.query);
      const conditions = [eq(suppliers.organisationId, orgId), isNull(suppliers.deletedAt)];

      if (query.search) {
        const pattern = `%${query.search}%`;
        conditions.push(or(ilike(suppliers.name, pattern), ilike(suppliers.phone, pattern))!);
      }

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(suppliers.createdAt, curDate),
            and(eq(suppliers.createdAt, curDate), lt(suppliers.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(suppliers)
        .where(and(...conditions))
        .orderBy(desc(suppliers.createdAt), desc(suppliers.id))
        .limit(query.limit + 1);

      return reply.status(200).send(
        buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id })),
      );
    },
  );

  app.post(
    '/suppliers',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const body = CreateSupplierSchema.parse(request.body);
      const [created] = await db
        .insert(suppliers)
        .values({
          organisationId: orgId,
          name: body.name,
          contactName: body.contactName ?? null,
          phone: body.phone ?? null,
          email: body.email ?? null,
          address: body.address ?? null,
        })
        .returning();
      return reply.status(201).send(created);
    },
  );

  app.patch(
    '/suppliers/:supplierId',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { supplierId } = z.object({ supplierId: UuidSchema }).parse(request.params);
      const body = UpdateSupplierSchema.parse(request.body);

      const [updated] = await db
        .update(suppliers)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.contactName !== undefined ? { contactName: body.contactName } : {}),
          ...(body.phone !== undefined ? { phone: body.phone } : {}),
          ...(body.email !== undefined ? { email: body.email } : {}),
          ...(body.address !== undefined ? { address: body.address } : {}),
          ...(body.active !== undefined ? { active: body.active } : {}),
        })
        .where(
          and(
            eq(suppliers.organisationId, orgId),
            eq(suppliers.id, supplierId),
            isNull(suppliers.deletedAt),
          ),
        )
        .returning();

      if (!updated) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Supplier not found.');
      }
      return reply.status(200).send(updated);
    },
  );

  // --- Products ---
  app.get(
    '/products',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = ProductQuerySchema.parse(request.query);

      if (query.storeId) {
        await requireStoreAccess(db, request.auth!, query.storeId, ROLE_ENUM);
      }

      const conditions = [eq(products.organisationId, orgId), isNull(products.deletedAt)];

      if (query.barcode) {
        conditions.push(eq(products.barcode, query.barcode));
      }
      if (query.categoryId) {
        conditions.push(eq(products.categoryId, query.categoryId));
      }
      if (query.active !== undefined) {
        conditions.push(eq(products.active, query.active === 'true'));
      }
      if (query.search) {
        const pattern = `%${query.search}%`;
        conditions.push(
          or(
            ilike(products.name, pattern),
            ilike(products.sku, pattern),
            eq(products.barcode, query.search),
            sql`${products.name} % ${query.search}`,
            sql`${products.sku} % ${query.search}`,
          )!,
        );
      }

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(products.updatedAt, curDate),
            and(eq(products.updatedAt, curDate), lt(products.id, cur.id)),
          )!,
        );
      }

      const orderBy = query.search && !query.cursor
        ? [
            desc(
              sql`GREATEST(similarity(${products.name}, ${query.search}), similarity(${products.sku}, ${query.search}))`,
            ),
            desc(products.updatedAt),
            desc(products.id),
          ]
        : [desc(products.updatedAt), desc(products.id)];

      const rows = await db
        .select()
        .from(products)
        .where(and(...conditions))
        .orderBy(...orderBy)
        .limit(query.limit + 1);

      const page = buildCursorPage(rows, query.limit, (r) => ({ t: r.updatedAt, id: r.id }));

      if (page.data.length > 0) {
        const productIds = page.data.map((p) => p.id);
        const categoryIds = Array.from(
          new Set(page.data.map((p) => p.categoryId).filter((id): id is string => id !== null)),
        );

        const [catRows, unitRows, balanceRows] = await Promise.all([
          categoryIds.length > 0
            ? db
                .select({ id: categories.id, name: categories.name })
                .from(categories)
                .where(
                  and(
                    eq(categories.organisationId, orgId),
                    inArray(categories.id, categoryIds),
                  ),
                )
            : Promise.resolve([]),
          db
            .select()
            .from(unitConversions)
            .where(
              and(
                eq(unitConversions.organisationId, orgId),
                inArray(unitConversions.productId, productIds),
              ),
            ),
          query.storeId
            ? db
                .select()
                .from(stockBalances)
                .where(
                  and(
                    eq(stockBalances.organisationId, orgId),
                    eq(stockBalances.storeId, query.storeId),
                    inArray(stockBalances.productId, productIds),
                  ),
                )
            : Promise.resolve([]),
        ]);

        const catMap = new Map(catRows.map((c) => [c.id, c.name]));
        const unitMap = new Map<string, (typeof unitConversions.$inferSelect)[]>();
        for (const u of unitRows) {
          const list = unitMap.get(u.productId) ?? [];
          list.push(u);
          unitMap.set(u.productId, list);
        }
        const balMap = new Map(balanceRows.map((b) => [b.productId, b]));

        return reply.status(200).send({
          data: page.data.map((p) => {
            const bal = balMap.get(p.id) ?? null;
            return {
              ...p,
              categoryName: p.categoryId ? (catMap.get(p.categoryId) ?? null) : null,
              unitConversions: unitMap.get(p.id) ?? [],
              ...(query.storeId
                ? {
                    stockBalance: bal,
                    quantityOnHand: bal?.quantityOnHand ?? '0.0000',
                    quantityReserved: bal?.quantityReserved ?? '0.0000',
                  }
                : {}),
            };
          }),
          page: page.page,
        });
      }

      return reply.status(200).send(page);
    },
  );

  app.get(
    '/products/:productId',
    { preHandler: [authenticate, requireRole(ROLE_ENUM)] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { productId } = z.object({ productId: UuidSchema }).parse(request.params);
      const { storeId } = z.object({ storeId: UuidSchema.optional() }).parse(request.query);

      if (storeId) {
        await requireStoreAccess(db, request.auth!, storeId, ROLE_ENUM);
      }

      const [product] = await db
        .select()
        .from(products)
        .where(
          and(
            eq(products.organisationId, orgId),
            eq(products.id, productId),
            isNull(products.deletedAt),
          ),
        )
        .limit(1);

      if (!product) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Product not found.');
      }

      const units = await db
        .select()
        .from(unitConversions)
        .where(
          and(
            eq(unitConversions.organisationId, orgId),
            eq(unitConversions.productId, product.id),
          ),
        );

      const linkedSuppliers = await db
        .select({
          supplierId: suppliers.id,
          supplierName: suppliers.name,
          supplierSku: productSuppliers.supplierSku,
          lastUnitCostMinor: productSuppliers.lastUnitCostMinor,
          leadTimeDays: productSuppliers.leadTimeDays,
          isPrimary: productSuppliers.isPrimary,
        })
        .from(productSuppliers)
        .innerJoin(
          suppliers,
          and(
            eq(suppliers.organisationId, productSuppliers.organisationId),
            eq(suppliers.id, productSuppliers.supplierId),
          ),
        )
        .where(
          and(
            eq(productSuppliers.organisationId, orgId),
            eq(productSuppliers.productId, product.id),
          ),
        );

      let stockBalance: typeof stockBalances.$inferSelect | null = null;
      if (storeId) {
        const [bal] = await db
          .select()
          .from(stockBalances)
          .where(
            and(
              eq(stockBalances.organisationId, orgId),
              eq(stockBalances.storeId, storeId),
              eq(stockBalances.productId, product.id),
            ),
          )
          .limit(1);
        stockBalance = bal ?? null;
      }

      return reply.status(200).send({
        ...product,
        units,
        unitConversions: units,
        suppliers: linkedSuppliers,
        ...(storeId ? { stockBalance } : {}),
      });
    },
  );

  app.post(
    '/products',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: false });
      const body = CreateProductSchema.parse(request.body);

      if (body.categoryId) {
        const [cat] = await db
          .select({ id: categories.id })
          .from(categories)
          .where(
            and(
              eq(categories.organisationId, orgId),
              eq(categories.id, body.categoryId),
              isNull(categories.deletedAt),
            ),
          )
          .limit(1);
        if (!cat) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Category not found.');
        }
      }

      const outcome = await db.transaction((tx) =>
        runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: null,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/products',
            idemKey,
            payload: body,
            statusCode: 201,
          },
          async () => {
            const [created] = await tx
              .insert(products)
              .values({
                organisationId: orgId,
                categoryId: body.categoryId ?? null,
                name: body.name,
                sku: body.sku,
                barcode: body.barcode ?? null,
                baseUnit: body.baseUnit,
                allowFractional: body.allowFractional,
                trackExpiry: body.trackExpiry,
                costPriceMinor: body.costPriceMinor,
                sellingPriceMinor: body.sellingPriceMinor,
                taxRateBps: body.taxRateBps,
                reorderLevel: body.reorderLevel,
                active: body.active,
              })
              .returning();
            return created!;
          },
        ),
      );

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.patch(
    '/products/:productId',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { productId } = z.object({ productId: UuidSchema }).parse(request.params);
      const body = UpdateProductSchema.parse(request.body);

      const isOrgWideOwner = request.auth!.roleScopes.some(
        (s) => s.role === 'OWNER' && s.storeId === null,
      );
      if (
        !isOrgWideOwner &&
        (body.costPriceMinor !== undefined ||
          body.sellingPriceMinor !== undefined ||
          body.taxRateBps !== undefined ||
          body.active !== undefined)
      ) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Only OWNER can modify org-wide product pricing, tax rate, or active status.',
        );
      }

      if (body.categoryId) {
        const [cat] = await db
          .select({ id: categories.id })
          .from(categories)
          .where(
            and(
              eq(categories.organisationId, orgId),
              eq(categories.id, body.categoryId),
              isNull(categories.deletedAt),
            ),
          )
          .limit(1);
        if (!cat) {
          throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Category not found.');
        }
      }

      const [existing] = await db
        .select()
        .from(products)
        .where(
          and(
            eq(products.organisationId, orgId),
            eq(products.id, productId),
            isNull(products.deletedAt),
          ),
        )
        .limit(1);

      if (!existing) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Product not found.');
      }

      if (body.expectedVersion !== undefined && existing.version !== body.expectedVersion) {
        throw new AppError(409, ERROR_CODES.VERSION_CONFLICT, 'Product version mismatch.', {
          expectedVersion: body.expectedVersion,
          currentVersion: existing.version,
        });
      }

      const conditions = [
        eq(products.organisationId, orgId),
        eq(products.id, productId),
        isNull(products.deletedAt),
      ];
      if (body.expectedVersion !== undefined) {
        conditions.push(eq(products.version, body.expectedVersion));
      }

      const [updated] = await db
        .update(products)
        .set({
          ...(body.categoryId !== undefined ? { categoryId: body.categoryId } : {}),
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.sku !== undefined ? { sku: body.sku } : {}),
          ...(body.barcode !== undefined ? { barcode: body.barcode } : {}),
          ...(body.baseUnit !== undefined ? { baseUnit: body.baseUnit } : {}),
          ...(body.allowFractional !== undefined ? { allowFractional: body.allowFractional } : {}),
          ...(body.trackExpiry !== undefined ? { trackExpiry: body.trackExpiry } : {}),
          ...(body.costPriceMinor !== undefined ? { costPriceMinor: body.costPriceMinor } : {}),
          ...(body.sellingPriceMinor !== undefined
            ? { sellingPriceMinor: body.sellingPriceMinor }
            : {}),
          ...(body.taxRateBps !== undefined ? { taxRateBps: body.taxRateBps } : {}),
          ...(body.reorderLevel !== undefined ? { reorderLevel: body.reorderLevel } : {}),
          ...(body.active !== undefined ? { active: body.active } : {}),
          version: existing.version + 1,
        })
        .where(and(...conditions))
        .returning();

      if (!updated) {
        throw new AppError(409, ERROR_CODES.VERSION_CONFLICT, 'Product version conflict.');
      }
      return reply.status(200).send(updated);
    },
  );

  app.post(
    '/products/:productId/units',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { productId } = z.object({ productId: UuidSchema }).parse(request.params);
      const body = CreateUnitConversionSchema.parse(request.body);

      const [product] = await db
        .select({ id: products.id, baseUnit: products.baseUnit })
        .from(products)
        .where(
          and(
            eq(products.organisationId, orgId),
            eq(products.id, productId),
            isNull(products.deletedAt),
          ),
        )
        .limit(1);

      if (!product) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Product not found.');
      }
      if (body.unitCode === product.baseUnit) {
        throw new AppError(
          422,
          ERROR_CODES.INVALID_UNIT_CONVERSION,
          'Conversion unitCode cannot equal product baseUnit.',
        );
      }

      const [created] = await db
        .insert(unitConversions)
        .values({
          organisationId: orgId,
          productId: product.id,
          unitCode: body.unitCode,
          factorToBase: body.factorToBase,
          barcode: body.barcode ?? null,
          isDefaultPurchaseUnit: body.isDefaultPurchaseUnit,
          isDefaultSaleUnit: body.isDefaultSaleUnit,
        })
        .returning();

      return reply.status(201).send(created);
    },
  );

  app.delete(
    '/products/:productId/units/:unitId',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { productId, unitId } = z
        .object({ productId: UuidSchema, unitId: UuidSchema })
        .parse(request.params);

      const deleted = await db
        .delete(unitConversions)
        .where(
          and(
            eq(unitConversions.organisationId, orgId),
            eq(unitConversions.productId, productId),
            eq(unitConversions.id, unitId),
          ),
        )
        .returning();

      if (deleted.length === 0) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Unit conversion not found.');
      }
      return reply.status(200).send({ ok: true });
    },
  );

  app.post(
    '/products/:productId/suppliers',
    { preHandler: [authenticate, requireRole(['OWNER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { productId } = z.object({ productId: UuidSchema }).parse(request.params);
      const body = LinkProductSupplierSchema.parse(request.body);

      const [product] = await db
        .select({ id: products.id })
        .from(products)
        .where(
          and(
            eq(products.organisationId, orgId),
            eq(products.id, productId),
            isNull(products.deletedAt),
          ),
        )
        .limit(1);
      if (!product) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Product not found.');
      }

      const [supplier] = await db
        .select({ id: suppliers.id })
        .from(suppliers)
        .where(
          and(
            eq(suppliers.organisationId, orgId),
            eq(suppliers.id, body.supplierId),
            isNull(suppliers.deletedAt),
          ),
        )
        .limit(1);
      if (!supplier) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Supplier not found.');
      }

      const [linked] = await db
        .insert(productSuppliers)
        .values({
          organisationId: orgId,
          productId: product.id,
          supplierId: supplier.id,
          supplierSku: body.supplierSku ?? null,
          lastUnitCostMinor: body.lastUnitCostMinor ?? null,
          leadTimeDays: body.leadTimeDays ?? null,
          isPrimary: body.isPrimary,
        })
        .onConflictDoUpdate({
          target: [
            productSuppliers.organisationId,
            productSuppliers.productId,
            productSuppliers.supplierId,
          ],
          set: {
            supplierSku: body.supplierSku ?? null,
            lastUnitCostMinor: body.lastUnitCostMinor ?? null,
            leadTimeDays: body.leadTimeDays ?? null,
            isPrimary: body.isPrimary,
          },
        })
        .returning();

      return reply.status(201).send(linked);
    },
  );

  // --- Customers ---
  app.get(
    '/customers',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'CASHIER', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const query = SearchCursorQuerySchema.parse(request.query);
      const conditions = [eq(customers.organisationId, orgId), isNull(customers.deletedAt)];

      if (query.search) {
        const pattern = `%${query.search}%`;
        conditions.push(or(ilike(customers.name, pattern), ilike(customers.phone, pattern))!);
      }

      if (query.cursor) {
        const cur = decodeCursor(query.cursor);
        const curDate = new Date(cur.t);
        conditions.push(
          or(
            lt(customers.createdAt, curDate),
            and(eq(customers.createdAt, curDate), lt(customers.id, cur.id)),
          )!,
        );
      }

      const rows = await db
        .select()
        .from(customers)
        .where(and(...conditions))
        .orderBy(desc(customers.createdAt), desc(customers.id))
        .limit(query.limit + 1);

      return reply.status(200).send(
        buildCursorPage(rows, query.limit, (r) => ({ t: r.createdAt, id: r.id })),
      );
    },
  );

  app.post(
    '/customers',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'CASHIER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const body = CreateCustomerSchema.parse(request.body);
      const canSetCreditLimit = request.auth!.roleScopes.some(
        (s) => s.role === 'OWNER' && s.storeId === null,
      );
      if (body.creditLimitMinor > 0 && !canSetCreditLimit) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Only OWNER can set customer creditLimitMinor.',
        );
      }

      const [created] = await db
        .insert(customers)
        .values({
          organisationId: orgId,
          name: body.name,
          phone: body.phone ?? null,
          address: body.address ?? null,
          creditLimitMinor: body.creditLimitMinor,
          currentBalanceMinor: 0,
        })
        .returning();

      return reply.status(201).send(created);
    },
  );

  app.patch(
    '/customers/:customerId',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { customerId } = z.object({ customerId: UuidSchema }).parse(request.params);
      const body = UpdateCustomerSchema.parse(request.body);
      const isOrgWideOwner = request.auth!.roleScopes.some(
        (s) => s.role === 'OWNER' && s.storeId === null,
      );
      if (!isOrgWideOwner && (body.creditLimitMinor !== undefined || body.active !== undefined)) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Only OWNER can modify customer creditLimitMinor or active status.',
        );
      }

      const [updated] = await db
        .update(customers)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.phone !== undefined ? { phone: body.phone } : {}),
          ...(body.address !== undefined ? { address: body.address } : {}),
          ...(body.creditLimitMinor !== undefined
            ? { creditLimitMinor: body.creditLimitMinor }
            : {}),
          ...(body.active !== undefined ? { active: body.active } : {}),
        })
        .where(
          and(
            eq(customers.organisationId, orgId),
            eq(customers.id, customerId),
            isNull(customers.deletedAt),
          ),
        )
        .returning();

      if (!updated) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Customer not found.');
      }
      return reply.status(200).send(updated);
    },
  );
}
