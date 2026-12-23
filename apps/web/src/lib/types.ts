import type {
  BaseUnit,
  CreditEntryType,
  LedgerEventType,
  MembershipStatus,
  NotificationSeverity,
  NotificationType,
  OrgStatus,
  PaymentMethod,
  PaymentStatus,
  PurchaseOrderStatus,
  Role,
  StockAdjustmentReason,
  SyncCommandStatus,
  SyncCommandType,
  SyncOutcome,
  SyncResolutionAction,
  TaxMode,
  TransferStatus,
  UserStatus,
} from '@kiranaos/contracts';

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  phone: string | null;
  isPlatformAdmin: boolean;
  status: UserStatus;
}

export interface AuthOrganisation {
  id: string;
  name: string;
  slug: string;
  currency: string;
  taxMode: TaxMode;
  timezone: string;
  status: OrgStatus;
}

export interface AuthMembership {
  id: string;
  organisationId: string;
  storeId: string | null;
  role: Role;
  status: MembershipStatus;
}

export interface StoreDto {
  id: string;
  organisationId: string;
  code: string;
  name: string;
  address: string | null;
  timezone: string;
  allowNegativeStock: boolean;
  active: boolean;
}

export interface CategoryDto {
  id: string;
  name: string;
  slug: string;
  parentId?: string | null;
  active?: boolean;
}

export interface SupplierDto {
  id: string;
  name: string;
  contactName?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  active?: boolean;
}

export interface UnitConversionDto {
  id: string;
  productId?: string;
  unitCode: string;
  factorToBase: string;
  barcode?: string | null;
  isDefaultPurchaseUnit?: boolean;
  isDefaultSaleUnit?: boolean;
}

export interface ProductDto {
  id: string;
  categoryId: string | null;
  categoryName?: string | null;
  name: string;
  sku: string;
  barcode: string | null;
  baseUnit: BaseUnit;
  allowFractional: boolean;
  trackExpiry: boolean;
  costPriceMinor: number;
  sellingPriceMinor: number;
  taxRateBps: number;
  reorderLevel: string;
  active: boolean;
  version?: number;
  quantityOnHand?: string;
  quantityReserved?: string;
  unitConversions?: UnitConversionDto[];
  deletedAt?: string | null;
  updatedAt?: string;
}

export interface StockBalanceDto {
  storeId: string;
  productId: string;
  productName?: string;
  sku?: string;
  baseUnit?: BaseUnit;
  reorderLevel?: string;
  quantityOnHand: string;
  quantityReserved: string;
  version: number;
  updatedAt?: string;
}

export interface ProductBatchDto {
  id: string;
  storeId: string;
  productId: string;
  productName?: string;
  sku?: string;
  batchNumber: string;
  quantity: string;
  unitCostMinor: number;
  receivedAt: string;
  expiresAt: string | null;
}

export interface InventoryLedgerEntryDto {
  id: string;
  storeId: string;
  productId: string;
  productName?: string;
  batchId: string | null;
  batchNumber?: string | null;
  eventType: LedgerEventType;
  quantityDelta: string;
  unitCostMinor: number | null;
  referenceType: string | null;
  referenceId: string | null;
  reason: string | null;
  createdAt: string;
}

export interface ReconciliationRowDto {
  storeId: string;
  productId: string;
  productName?: string;
  sku?: string;
  balanceQty: string;
  ledgerQty: string;
  batchQty: string;
  balanceVsLedgerDrift: string;
  balanceVsBatchDrift: string;
}

export interface CustomerDto {
  id: string;
  name: string;
  phone: string | null;
  address: string | null;
  creditLimitMinor: number;
  currentBalanceMinor: number;
  active?: boolean;
  deletedAt?: string | null;
  updatedAt?: string;
}

export interface CreditLedgerEntryDto {
  id: string;
  customerId: string;
  storeId: string | null;
  type?: CreditEntryType;
  entryType?: CreditEntryType;
  amountMinor: number;
  balanceAfterMinor: number;
  notes?: string | null;
  referenceNote?: string | null;
  saleId?: string | null;
  createdAt: string;
}

export interface SaleItemDto {
  productId: string;
  productName?: string;
  batchId?: string | null;
  inputUnit?: string;
  quantity: string;
  unitPriceMinor: number;
  taxMinor: number;
  lineTotalMinor: number;
}

export interface SaleDto {
  id?: string;
  saleId: string;
  receiptNumber: string;
  storeId?: string;
  customerId?: string | null;
  status?: string;
  currency: string;
  taxMode: TaxMode;
  subtotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  totalAmountMinor: number;
  amountPaidMinor: number;
  amountCreditMinor: number;
  paymentMethod?: PaymentMethod;
  paymentStatus: PaymentStatus;
  customerBalanceAfterMinor?: number | null;
  items: SaleItemDto[];
  createdAt: string;
}

export interface PurchaseOrderItemDto {
  id?: string;
  productId: string;
  productName?: string;
  inputUnit: string;
  inputQuantity: string;
  receivedQuantity?: string;
  receivedQtyBase?: string;
  unitCostMinor: number;
  taxRateBps: number;
}

export interface PurchaseReceiptSummaryDto {
  id: string;
  invoiceNumber?: string | null;
  invoiceFileId?: string | null;
  totalAmountMinor: number;
  receivedAt: string;
}

export interface PurchaseOrderDto {
  id: string;
  poNumber: string;
  storeId: string;
  supplierId: string;
  supplierName?: string;
  status: PurchaseOrderStatus;
  notes?: string | null;
  expectedTotalMinor?: number;
  totalAmountMinor?: number;
  items: PurchaseOrderItemDto[];
  receipts?: PurchaseReceiptSummaryDto[];
  createdAt: string;
}

export interface StockTransferItemDto {
  id: string;
  productId: string;
  productName?: string;
  quantityRequested: string;
  quantityDispatched?: string;
  quantityReceived?: string;
}

export interface StockTransferDto {
  id: string;
  transferNumber: string;
  fromStoreId: string;
  fromStoreName?: string;
  toStoreId: string;
  toStoreName?: string;
  status: TransferStatus;
  notes?: string | null;
  items: StockTransferItemDto[];
  createdAt: string;
}

export interface NotificationDto {
  id: string;
  type: NotificationType;
  severity: NotificationSeverity;
  title: string;
  body?: string;
  message?: string;
  storeId: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface SyncConflictInfo {
  code: string;
  message: string;
  expected: Record<string, unknown>;
  actual: Record<string, unknown>;
  suggestedResolutions: SyncResolutionAction[];
}

export type LocalCommandStatus = 'LOCAL_QUEUED' | 'IN_FLIGHT' | SyncCommandStatus;

export interface OfflineCommandRecord {
  commandId: string;
  deviceId: string;
  deviceSeq: number;
  storeId: string;
  type: SyncCommandType;
  payload: Record<string, unknown>;
  clientCreatedAt: string;
  status: LocalCommandStatus;
  attempts: number;
  lastError: string | null;
  conflict: SyncConflictInfo | null;
  serverResult: Record<string, unknown> | null;
}

export interface LocalReceiptRecord {
  localRef: string;
  commandId: string | null;
  storeId: string;
  storeName: string;
  receiptNumber: string | null;
  syncState: 'PENDING_SYNC' | 'SYNCED' | 'CONFLICT' | 'VOIDED';
  currency: string;
  taxMode: TaxMode;
  paymentMethod: PaymentMethod;
  subtotalMinor: number;
  taxMinor: number;
  totalAmountMinor: number;
  amountPaidMinor: number;
  amountCreditMinor: number;
  customerName: string | null;
  items: Array<{
    productId: string;
    name: string;
    inputUnit: string;
    inputQuantity: string;
    unitPriceMinor: number;
    taxMinor: number;
    lineTotalMinor: number;
  }>;
  createdAt: string;
}

export interface SyncCommandBatchOutcome {
  commandId: string;
  status: SyncOutcome;
  result?: Record<string, unknown>;
  conflict?: SyncConflictInfo;
  error?: {
    code: string;
    message: string;
  };
}

export interface StaffMemberDto {
  id: string;
  userId: string;
  email: string;
  fullName: string;
  role: Role;
  storeId: string | null;
  status: MembershipStatus;
}

export interface SalesReportSummary {
  totalRevenueMinor: number;
  totalTaxMinor: number;
  saleCount: number;
  creditIssuedMinor: number;
  daily: Array<{ date: string; revenueMinor: number; count: number }>;
}

export interface MoverRowDto {
  productId: string;
  name: string;
  sku: string;
  quantitySold: string;
  revenueMinor: number;
}

export interface StoreComparisonRowDto {
  storeId: string;
  storeName: string;
  revenueMinor: number;
  saleCount: number;
  lowStockCount: number;
}

export type StockAdjustmentDraft = {
  storeId: string;
  reasonCode: StockAdjustmentReason;
  notes?: string;
  items: Array<{
    productId: string;
    batchId?: string | null;
    quantityDelta: string;
  }>;
};
