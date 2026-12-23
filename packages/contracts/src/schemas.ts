import { z } from 'zod';
import {
  BASE_UNIT_ENUM,
  ErrorCodeSchema,
  LEDGER_EVENT_ENUM,
  MEMBERSHIP_STATUS_ENUM,
  NOTIFICATION_SEVERITY_ENUM,
  NOTIFICATION_TYPE_ENUM,
  ORG_STATUS_ENUM,
  PAYMENT_METHOD_ENUM,
  PAYMENT_STATUS_ENUM,
  PURCHASE_ORDER_STATUS_ENUM,
  ROLE_ENUM,
  STOCK_ADJUSTMENT_REASON_ENUM,
  SYNC_COMMAND_TYPE_ENUM,
  SYNC_OUTCOME_ENUM,
  SYNC_RESOLUTION_ACTION_ENUM,
  TAX_MODE_ENUM,
  TRANSFER_STATUS_ENUM,
  USER_STATUS_ENUM,
} from './enums.js';

// --- Primitives ---
export const UuidSchema = z.string().uuid();
export const CurrencyCodeSchema = z.string().regex(/^[A-Z]{3}$/);
export const SlugSchema = z.string().regex(/^[a-z0-9-]+$/).min(2).max(80);
export const DeviceIdSchema = z.string().regex(/^[a-z0-9_]{3,40}$/);
export const CommandIdSchema = z.string().regex(/^[a-z0-9_]{3,40}-\d{10}$/);
export const DecimalQuantitySchema = z.string().regex(/^\d{1,12}(\.\d{1,4})?$/);
export const PositiveQuantitySchema = DecimalQuantitySchema.refine(
  (v) => Number(v) > 0,
  'Quantity must be greater than zero',
);
export const FactorToBaseSchema = z
  .string()
  .regex(/^\d{1,10}(\.\d{1,6})?$/)
  .refine((v) => Number(v) > 0, 'Factor must be greater than zero');
export const NonNegativeMinorSchema = z.number().int().nonnegative().max(1_000_000_000_000);
export const TaxRateBpsSchema = z.number().int().min(0).max(10_000);
export const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const IsoDateTimeSchema = z.string().datetime({ offset: true });

// --- Common Envelopes & Pagination ---
export const CursorPageQuerySchema = z.object({
  cursor: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const CursorPageInfoSchema = z.object({
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});

export const ApiErrorBodySchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  details: z.record(z.unknown()).optional(),
  requestId: z.string(),
});

export const ApiErrorEnvelopeSchema = z.object({
  error: ApiErrorBodySchema,
});

// --- Auth & Tenancy ---
export const MembershipDtoSchema = z.object({
  id: UuidSchema,
  organisationId: UuidSchema,
  storeId: UuidSchema.nullable(),
  role: z.enum(ROLE_ENUM),
  status: z.enum(MEMBERSHIP_STATUS_ENUM),
});

export const UserDtoSchema = z.object({
  id: UuidSchema,
  email: z.string().email(),
  fullName: z.string(),
  phone: z.string().nullable(),
  isPlatformAdmin: z.boolean(),
  status: z.enum(USER_STATUS_ENUM),
});

export const OrganisationDtoSchema = z.object({
  id: UuidSchema,
  name: z.string(),
  slug: SlugSchema,
  currency: CurrencyCodeSchema,
  taxMode: z.enum(TAX_MODE_ENUM),
  timezone: z.string(),
  status: z.enum(ORG_STATUS_ENUM),
});

export const RegisterRequestSchema = z.object({
  organisationName: z.string().trim().min(2).max(120),
  organisationSlug: SlugSchema.optional(),
  storeName: z.string().trim().min(2).max(120).default('Main Store'),
  storeCode: z.string().trim().min(2).max(24).default('MAIN'),
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(254),
  phone: z.string().trim().min(6).max(24).optional(),
  password: z.string().min(10).max(128),
  currency: CurrencyCodeSchema.default('INR'),
  taxMode: z.enum(TAX_MODE_ENUM).default('EXCLUSIVE'),
  timezone: z.string().min(1).max(64).default('Asia/Kolkata'),
});

export const LoginRequestSchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
  deviceId: DeviceIdSchema.optional(),
});

export const LoginResponseSchema = z.object({
  accessToken: z.string(),
  user: UserDtoSchema,
  organisation: OrganisationDtoSchema.nullable(),
  memberships: z.array(MembershipDtoSchema),
});

export const AuthMeResponseSchema = z.object({
  user: UserDtoSchema,
  organisation: OrganisationDtoSchema.nullable(),
  memberships: z.array(MembershipDtoSchema),
});

export const DeviceRegistrationRequestSchema = z.object({
  storeId: UuidSchema,
  deviceId: DeviceIdSchema,
  label: z.string().trim().min(2).max(80),
});

export const AcceptInvitationRequestSchema = z.object({
  inviteToken: z.string().min(32).max(128),
  fullName: z.string().trim().min(2).max(120).optional(),
  password: z.string().min(10).max(128).optional(),
});

// --- Stores & Staff ---
export const StoreSchema = z.object({
  id: UuidSchema,
  organisationId: UuidSchema,
  code: z.string().min(1).max(24),
  name: z.string().min(1).max(120),
  address: z.string().nullable(),
  timezone: z.string().min(1).max(64),
  allowNegativeStock: z.boolean(),
  active: z.boolean(),
});

export const CreateStoreSchema = z.object({
  code: z.string().trim().min(2).max(24),
  name: z.string().trim().min(2).max(120),
  address: z.string().trim().max(500).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  allowNegativeStock: z.boolean().default(false),
});

export const UpdateStoreSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  address: z.string().trim().max(500).nullable().optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  allowNegativeStock: z.boolean().optional(),
  active: z.boolean().optional(),
});

export const UpdateOrganisationSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  taxMode: z.enum(TAX_MODE_ENUM).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
  businessHoursJson: z.record(z.unknown()).optional(),
});

export const CreateStaffInviteSchema = z
  .object({
    email: z.string().trim().email().max(254),
    fullName: z.string().trim().min(2).max(120),
    role: z.enum(ROLE_ENUM),
    storeId: UuidSchema.nullable().default(null),
  })
  .superRefine((data, ctx) => {
    const isOrgWideRole = data.role === 'OWNER' || data.role === 'ACCOUNTANT';
    if (isOrgWideRole && data.storeId !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['storeId'],
        message: `${data.role} membership must have storeId = null`,
      });
    }
    if (!isOrgWideRole && data.storeId === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['storeId'],
        message: `${data.role} membership requires a storeId`,
      });
    }
  });

export const UpdateStaffMembershipSchema = z.object({
  role: z.enum(ROLE_ENUM).optional(),
  storeId: UuidSchema.nullable().optional(),
  storeIds: z.array(UuidSchema).optional(),
  status: z.enum(MEMBERSHIP_STATUS_ENUM).optional(),
});

export const AdminCreateOrganisationSchema = z.object({
  name: z.string().trim().min(2).max(120),
  slug: SlugSchema.optional(),
  currency: CurrencyCodeSchema.default('INR'),
  taxMode: z.enum(TAX_MODE_ENUM).default('EXCLUSIVE'),
  timezone: z.string().trim().min(1).max(64).default('Asia/Kolkata'),
  storeName: z.string().trim().min(2).max(120).default('Main Store'),
  storeCode: z.string().trim().min(2).max(24).default('MAIN'),
  ownerEmail: z.string().trim().email().max(254).optional(),
  ownerFullName: z.string().trim().min(2).max(120).optional(),
  ownerPassword: z.string().min(10).max(128).optional(),
});

export const AdminUpdateOrganisationSchema = z.object({
  status: z.enum(ORG_STATUS_ENUM).optional(),
  name: z.string().trim().min(2).max(120).optional(),
  taxMode: z.enum(TAX_MODE_ENUM).optional(),
  timezone: z.string().trim().min(1).max(64).optional(),
});

// --- Categories, Suppliers, Products & Batches ---
export const CreateCategorySchema = z.object({
  name: z.string().trim().min(1).max(80),
  slug: SlugSchema.optional(),
  parentId: UuidSchema.nullable().optional(),
});

export const UpdateCategorySchema = CreateCategorySchema.partial().extend({
  active: z.boolean().optional(),
});

export const CreateSupplierSchema = z.object({
  name: z.string().trim().min(1).max(140),
  contactName: z.string().trim().max(100).optional(),
  phone: z.string().trim().max(24).optional(),
  email: z.string().trim().email().max(254).optional(),
  address: z.string().trim().max(500).optional(),
  gstin: z.string().trim().max(24).optional(),
  notes: z.string().trim().max(1000).optional(),
});

export const UpdateSupplierSchema = CreateSupplierSchema.partial().extend({
  active: z.boolean().optional(),
});

export const CreateUnitConversionSchema = z.object({
  unitCode: z.string().trim().min(1).max(16),
  factorToBase: FactorToBaseSchema,
  barcode: z.string().trim().min(1).max(64).optional(),
  isDefaultPurchaseUnit: z.boolean().default(false),
  isDefaultSaleUnit: z.boolean().default(false),
});

export const CreateProductSchema = z.object({
  categoryId: UuidSchema.nullable().optional(),
  name: z.string().trim().min(1).max(160),
  sku: z.string().trim().min(1).max(64),
  barcode: z.string().trim().min(1).max(64).nullable().optional(),
  baseUnit: z.enum(BASE_UNIT_ENUM),
  allowFractional: z.boolean().default(false),
  trackExpiry: z.boolean().default(false),
  costPriceMinor: NonNegativeMinorSchema,
  sellingPriceMinor: NonNegativeMinorSchema,
  taxRateBps: TaxRateBpsSchema.default(0),
  reorderLevel: DecimalQuantitySchema.default('0.0000'),
  active: z.boolean().default(true),
});

export const UpdateProductSchema = CreateProductSchema.partial().extend({
  expectedVersion: z.number().int().positive().optional(),
});

export const ProductQuerySchema = CursorPageQuerySchema.extend({
  search: z.string().trim().optional(),
  barcode: z.string().trim().optional(),
  categoryId: UuidSchema.optional(),
  storeId: UuidSchema.optional(),
  active: z.enum(['true', 'false']).optional(),
});

// --- Purchases ---
export const CreatePurchaseOrderSchema = z.object({
  storeId: UuidSchema,
  supplierId: UuidSchema,
  status: z.enum(['DRAFT', 'ORDERED']).default('ORDERED'),
  notes: z.string().trim().max(1000).optional(),
  items: z
    .array(
      z.object({
        productId: UuidSchema,
        inputUnit: z.string().trim().min(1).max(16),
        inputQuantity: PositiveQuantitySchema,
        unitCostMinor: NonNegativeMinorSchema,
        taxRateBps: TaxRateBpsSchema.default(0),
      }),
    )
    .min(1),
});

export const UpdatePurchaseOrderSchema = z.object({
  supplierId: UuidSchema.optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
  items: z
    .array(
      z.object({
        productId: UuidSchema,
        inputUnit: z.string().trim().min(1).max(16),
        inputQuantity: PositiveQuantitySchema,
        unitCostMinor: NonNegativeMinorSchema,
        taxRateBps: TaxRateBpsSchema.default(0),
      }),
    )
    .min(1)
    .optional(),
});

export const ReceivePurchaseSchema = z.object({
  storeId: UuidSchema,
  invoiceNumber: z.string().trim().min(1).max(64).optional(),
  invoiceFileId: UuidSchema.optional(),
  items: z
    .array(
      z.object({
        productId: UuidSchema,
        inputUnit: z.string().trim().min(1).max(16),
        inputQuantity: PositiveQuantitySchema,
        unitCostMinor: NonNegativeMinorSchema,
        batchNumber: z.string().trim().min(1).max(64),
        expiresAt: IsoDateSchema.nullable().optional(),
      }),
    )
    .min(1),
});

export const DirectReceivePurchaseSchema = ReceivePurchaseSchema.extend({
  supplierId: UuidSchema,
  notes: z.string().trim().max(1000).optional(),
});

export const CreateSupplierPaymentSchema = z.object({
  storeId: UuidSchema,
  purchaseOrderId: UuidSchema.nullable().optional(),
  purchaseReceiptId: UuidSchema.nullable().optional(),
  amountMinor: z.number().int().positive(),
  method: z.enum(['CASH', 'DIGITAL_MOCK', 'BANK_TRANSFER']),
  referenceNote: z.string().trim().max(120).optional(),
});

export const PurchaseQuerySchema = CursorPageQuerySchema.extend({
  storeId: UuidSchema.optional(),
  supplierId: UuidSchema.optional(),
  status: z.enum(PURCHASE_ORDER_STATUS_ENUM).optional(),
});

// --- Stock Adjustments & Transfers ---
export const CreateStockAdjustmentSchema = z.object({
  storeId: UuidSchema,
  reasonCode: z.enum(STOCK_ADJUSTMENT_REASON_ENUM),
  notes: z.string().trim().max(1000).optional(),
  items: z
    .array(
      z
        .object({
          productId: UuidSchema,
          batchId: UuidSchema.nullable().optional(),
          quantityDelta: z
            .string()
            .regex(/^-?\d{1,12}(\.\d{1,4})?$/)
            .refine((v) => Number(v) !== 0, 'quantityDelta cannot be zero')
            .optional(),
          countedQuantity: DecimalQuantitySchema.optional(),
        })
        .refine(
          (v) => v.quantityDelta !== undefined || v.countedQuantity !== undefined,
          'Either quantityDelta or countedQuantity is required',
        ),
    )
    .min(1),
});

export const CreateStockTransferSchema = z
  .object({
    fromStoreId: UuidSchema,
    toStoreId: UuidSchema,
    notes: z.string().trim().max(1000).optional(),
    items: z
      .array(
        z.object({
          productId: UuidSchema,
          quantityRequested: PositiveQuantitySchema,
        }),
      )
      .min(1),
  })
  .refine((v) => v.fromStoreId !== v.toStoreId, {
    message: 'fromStoreId and toStoreId must differ',
    path: ['toStoreId'],
  });

export const ReceiveStockTransferSchema = z.object({
  items: z
    .array(
      z.object({
        transferItemId: UuidSchema,
        quantityReceived: DecimalQuantitySchema,
      }),
    )
    .min(1),
});

export const InventoryLedgerQuerySchema = CursorPageQuerySchema.extend({
  storeId: UuidSchema,
  productId: UuidSchema.optional(),
  eventType: z.enum(LEDGER_EVENT_ENUM).optional(),
  from: IsoDateTimeSchema.optional(),
  to: IsoDateTimeSchema.optional(),
});

export const ReconciliationRepairSchema = z.object({
  storeId: UuidSchema,
  productId: UuidSchema,
  direction: z.enum(['ALIGN_BALANCE_TO_LEDGER', 'LEDGER_CORRECTION_TO_COUNT']),
  countedQuantity: DecimalQuantitySchema.optional(),
  reason: z.string().trim().min(3).max(500),
});

// --- Sales & Customers ---
export const CreateSaleItemSchema = z.object({
  productId: UuidSchema,
  inputUnit: z.string().trim().min(1).max(16),
  inputQuantity: PositiveQuantitySchema,
  discountMinor: NonNegativeMinorSchema.default(0),
});

export const CreateSaleSchema = z.object({
  storeId: UuidSchema,
  customerId: UuidSchema.nullable().optional(),
  paymentMethod: z.enum(PAYMENT_METHOD_ENUM),
  amountPaidMinor: NonNegativeMinorSchema.default(0),
  items: z.array(CreateSaleItemSchema).min(1),
  overrideReason: z.string().trim().max(500).optional(),
});

export const VoidSaleSchema = z.object({
  reason: z.string().trim().min(3).max(500),
});

export const CreateSaleReturnSchema = z.object({
  reason: z.string().trim().min(3).max(500),
  refundMethod: z.enum(['CASH', 'DIGITAL_MOCK', 'CREDIT_REVERSAL']).optional(),
  items: z
    .array(
      z.object({
        saleItemId: UuidSchema,
        quantity: PositiveQuantitySchema,
      }),
    )
    .min(1),
});

export const SaleQuerySchema = CursorPageQuerySchema.extend({
  storeId: UuidSchema.optional(),
  paymentStatus: z.enum(PAYMENT_STATUS_ENUM).optional(),
  paymentMethod: z.enum(PAYMENT_METHOD_ENUM).optional(),
  status: z.string().trim().optional(),
  search: z.string().trim().optional(),
  from: IsoDateTimeSchema.optional(),
  to: IsoDateTimeSchema.optional(),
});

export const CreateCustomerSchema = z.object({
  name: z.string().trim().min(1).max(140),
  phone: z.string().trim().min(6).max(24).optional(),
  address: z.string().trim().max(500).optional(),
  creditLimitMinor: NonNegativeMinorSchema.default(0),
});

export const UpdateCustomerSchema = CreateCustomerSchema.partial().extend({
  active: z.boolean().optional(),
});

export const CreateCreditPaymentSchema = z.object({
  storeId: UuidSchema,
  amountMinor: z.number().int().positive(),
  method: z.enum(['CASH', 'DIGITAL_MOCK']),
  referenceNote: z.string().trim().max(120).optional(),
});

// --- Offline Sync ---
export const SyncCommandPayloadSchema = z.union([
  CreateSaleSchema.omit({ storeId: true }),
  CreateCreditPaymentSchema.omit({ storeId: true }).extend({ customerId: UuidSchema }),
  CreateStockAdjustmentSchema.omit({ storeId: true }),
]);

export const SyncCommandSchema = z.object({
  commandId: CommandIdSchema,
  deviceSeq: z.number().int().min(1).max(9_999_999_999),
  type: z.enum(SYNC_COMMAND_TYPE_ENUM),
  clientCreatedAt: IsoDateTimeSchema,
  payload: z.record(z.unknown()),
});

export const SyncCommandsBatchSchema = z.object({
  deviceId: DeviceIdSchema,
  storeId: UuidSchema,
  commands: z.array(SyncCommandSchema).min(1).max(50),
});

export const SyncConflictSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  expected: z.record(z.unknown()),
  actual: z.record(z.unknown()),
  suggestedResolutions: z.array(z.enum(SYNC_RESOLUTION_ACTION_ENUM)),
});

export const SyncCommandResultSchema = z.object({
  commandId: CommandIdSchema,
  status: z.enum(SYNC_OUTCOME_ENUM),
  result: z.record(z.unknown()).optional(),
  conflict: SyncConflictSchema.optional(),
  error: z
    .object({
      code: ErrorCodeSchema,
      message: z.string(),
    })
    .optional(),
});

export const ResolveSyncConflictSchema = z.object({
  action: z.enum(SYNC_RESOLUTION_ACTION_ENUM),
  reason: z.string().trim().min(3).max(500).optional(),
  adjustedItems: z.array(CreateSaleItemSchema).optional(),
});

export const SyncChangesQuerySchema = z.object({
  storeId: UuidSchema,
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(200),
});

// --- Reports & Notifications ---
export const ReportDateRangeQuerySchema = z.object({
  storeId: UuidSchema.optional(),
  from: IsoDateSchema.optional(),
  to: IsoDateSchema.optional(),
});

export const CreateExportSchema = z.object({
  reportType: z.enum(['SALES', 'INVENTORY', 'CREDIT_AGING', 'LEDGER']),
  storeId: UuidSchema.optional(),
  from: IsoDateSchema.optional(),
  to: IsoDateSchema.optional(),
});

export const NotificationsQuerySchema = CursorPageQuerySchema.extend({
  unreadOnly: z.enum(['true', 'false']).optional(),
  type: z.enum(NOTIFICATION_TYPE_ENUM).optional(),
  severity: z.enum(NOTIFICATION_SEVERITY_ENUM).optional(),
});

// Export unused-enum guards cleanly via schema re-exports
export const TransferStatusQuerySchema = z.enum(TRANSFER_STATUS_ENUM);
