import { z } from 'zod';

export const ROLE_ENUM = [
  'OWNER',
  'MANAGER',
  'CASHIER',
  'INVENTORY_CLERK',
  'ACCOUNTANT',
] as const;
export type Role = (typeof ROLE_ENUM)[number];
export const RoleSchema = z.enum(ROLE_ENUM);

export const PLATFORM_ROLE_ENUM = ['PLATFORM_ADMIN'] as const;
export type PlatformRole = (typeof PLATFORM_ROLE_ENUM)[number];
export const PlatformRoleSchema = z.enum(PLATFORM_ROLE_ENUM);

export const ORG_STATUS_ENUM = ['ACTIVE', 'SUSPENDED'] as const;
export type OrgStatus = (typeof ORG_STATUS_ENUM)[number];
export const OrgStatusSchema = z.enum(ORG_STATUS_ENUM);

export const USER_STATUS_ENUM = ['ACTIVE', 'INVITED', 'SUSPENDED'] as const;
export type UserStatus = (typeof USER_STATUS_ENUM)[number];
export const UserStatusSchema = z.enum(USER_STATUS_ENUM);

export const MEMBERSHIP_STATUS_ENUM = ['INVITED', 'ACTIVE', 'REVOKED'] as const;
export type MembershipStatus = (typeof MEMBERSHIP_STATUS_ENUM)[number];
export const MembershipStatusSchema = z.enum(MEMBERSHIP_STATUS_ENUM);

export const TAX_MODE_ENUM = ['EXCLUSIVE', 'INCLUSIVE'] as const;
export type TaxMode = (typeof TAX_MODE_ENUM)[number];
export const TaxModeSchema = z.enum(TAX_MODE_ENUM);

export const BASE_UNIT_ENUM = ['pcs', 'g', 'kg', 'ml', 'l', 'pack'] as const;
export type BaseUnit = (typeof BASE_UNIT_ENUM)[number];
export const BaseUnitSchema = z.enum(BASE_UNIT_ENUM);

export const SYNC_COMMAND_TYPE_ENUM = [
  'CREATE_SALE',
  'CREATE_CREDIT_PAYMENT',
  'CREATE_STOCK_ADJUSTMENT',
] as const;
export type SyncCommandType = (typeof SYNC_COMMAND_TYPE_ENUM)[number];
export const SyncCommandTypeSchema = z.enum(SYNC_COMMAND_TYPE_ENUM);

export const SYNC_OUTCOME_ENUM = [
  'APPLIED',
  'DUPLICATE',
  'CONFLICT',
  'REJECTED',
] as const;
export type SyncOutcome = (typeof SYNC_OUTCOME_ENUM)[number];
export const SyncOutcomeSchema = z.enum(SYNC_OUTCOME_ENUM);

export const SYNC_COMMAND_STATUS_ENUM = [
  'APPLIED',
  'DUPLICATE',
  'CONFLICT',
  'REJECTED',
  'RESOLVED',
] as const;
export type SyncCommandStatus = (typeof SYNC_COMMAND_STATUS_ENUM)[number];
export const SyncCommandStatusSchema = z.enum(SYNC_COMMAND_STATUS_ENUM);

export const SYNC_RESOLUTION_ACTION_ENUM = [
  'ADJUST_QTY',
  'PARTIAL',
  'VOID',
  'OVERRIDE',
] as const;
export type SyncResolutionAction = (typeof SYNC_RESOLUTION_ACTION_ENUM)[number];
export const SyncResolutionActionSchema = z.enum(SYNC_RESOLUTION_ACTION_ENUM);

export const LEDGER_EVENT_ENUM = [
  'PURCHASE_RECEIPT',
  'SALE',
  'SALE_VOID',
  'RETURN',
  'TRANSFER_OUT',
  'TRANSFER_IN',
  'ADJUSTMENT',
  'EXPIRY_WRITEOFF',
  'CLEARANCE_SALE',
  'RECONCILIATION_REPAIR',
  'OPENING_STOCK',
] as const;
export type LedgerEventType = (typeof LEDGER_EVENT_ENUM)[number];
export const LedgerEventTypeSchema = z.enum(LEDGER_EVENT_ENUM);

export const STOCK_ADJUSTMENT_REASON_ENUM = [
  'DAMAGE',
  'EXPIRY_WRITEOFF',
  'SHRINKAGE',
  'CYCLE_COUNT',
  'OPENING_STOCK',
  'CLEARANCE',
  'RECONCILIATION_REPAIR',
] as const;
export type StockAdjustmentReason = (typeof STOCK_ADJUSTMENT_REASON_ENUM)[number];
export const StockAdjustmentReasonSchema = z.enum(STOCK_ADJUSTMENT_REASON_ENUM);

export const TRANSFER_STATUS_ENUM = [
  'DRAFT',
  'DISPATCHED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
  'CANCELLED',
] as const;
export type TransferStatus = (typeof TRANSFER_STATUS_ENUM)[number];
export const TransferStatusSchema = z.enum(TRANSFER_STATUS_ENUM);

export const PURCHASE_ORDER_STATUS_ENUM = [
  'DRAFT',
  'ORDERED',
  'PARTIALLY_RECEIVED',
  'RECEIVED',
  'CANCELLED',
] as const;
export type PurchaseOrderStatus = (typeof PURCHASE_ORDER_STATUS_ENUM)[number];
export const PurchaseOrderStatusSchema = z.enum(PURCHASE_ORDER_STATUS_ENUM);

export const PAYMENT_METHOD_ENUM = ['CASH', 'CREDIT', 'DIGITAL_MOCK', 'SPLIT'] as const;
export type PaymentMethod = (typeof PAYMENT_METHOD_ENUM)[number];
export const PaymentMethodSchema = z.enum(PAYMENT_METHOD_ENUM);

export const PAYMENT_STATUS_ENUM = ['PAID', 'PARTIAL', 'UNPAID', 'REFUNDED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUS_ENUM)[number];
export const PaymentStatusSchema = z.enum(PAYMENT_STATUS_ENUM);

export const CREDIT_ENTRY_TYPE_ENUM = [
  'SALE_DEBIT',
  'REPAYMENT',
  'VOID_CREDIT',
  'RETURN_CREDIT',
  'MANUAL_ADJUSTMENT',
] as const;
export type CreditEntryType = (typeof CREDIT_ENTRY_TYPE_ENUM)[number];
export const CreditEntryTypeSchema = z.enum(CREDIT_ENTRY_TYPE_ENUM);

export const NOTIFICATION_TYPE_ENUM = [
  'LOW_STOCK',
  'EXPIRING_SOON',
  'EXPIRED_BATCH',
  'SYNC_CONFLICT',
  'JOB_DLQ',
  'TRANSFER_PENDING',
  'REPORT_READY',
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPE_ENUM)[number];
export const NotificationTypeSchema = z.enum(NOTIFICATION_TYPE_ENUM);

export const NOTIFICATION_SEVERITY_ENUM = ['INFO', 'WARN', 'CRITICAL'] as const;
export type NotificationSeverity = (typeof NOTIFICATION_SEVERITY_ENUM)[number];
export const NotificationSeveritySchema = z.enum(NOTIFICATION_SEVERITY_ENUM);

export const OUTBOX_EVENT_TYPES = {
  SALE_COMPLETED: 'SALE_COMPLETED',
  SALE_VOIDED: 'SALE_VOIDED',
  SALE_RETURNED: 'SALE_RETURNED',
  CREDIT_REPAYMENT_RECORDED: 'CREDIT_REPAYMENT_RECORDED',
  SUPPLIER_PAYMENT_RECORDED: 'SUPPLIER_PAYMENT_RECORDED',
  STOCK_ADJUSTED: 'STOCK_ADJUSTED',
  RECONCILIATION_REPAIRED: 'RECONCILIATION_REPAIRED',
  TRANSFER_DISPATCHED: 'TRANSFER_DISPATCHED',
  TRANSFER_RECEIVED: 'TRANSFER_RECEIVED',
  PURCHASE_RECEIVED: 'PURCHASE_RECEIVED',
  INVOICE_OCR_REQUESTED: 'INVOICE_OCR_REQUESTED',
  REPORT_EXPORT_REQUESTED: 'REPORT_EXPORT_REQUESTED',
  SYNC_CONFLICT_RESOLVED: 'SYNC_CONFLICT_RESOLVED',
  STAFF_INVITED: 'staff.invited',
} as const;
export type OutboxEventType = (typeof OUTBOX_EVENT_TYPES)[keyof typeof OUTBOX_EVENT_TYPES];
export const OUTBOX_EVENT_TYPE_ENUM = Object.values(OUTBOX_EVENT_TYPES) as [
  OutboxEventType,
  ...OutboxEventType[],
];

export const ERROR_CODES = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  INSUFFICIENT_STOCK: 'INSUFFICIENT_STOCK',
  CREDIT_LIMIT_EXCEEDED: 'CREDIT_LIMIT_EXCEEDED',
  INVALID_STATE_TRANSITION: 'INVALID_STATE_TRANSITION',
  DUPLICATE_KEY: 'DUPLICATE_KEY',
  VERSION_CONFLICT: 'VERSION_CONFLICT',
  FILE_TOO_LARGE: 'FILE_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  IDEMPOTENCY_IN_PROGRESS: 'IDEMPOTENCY_IN_PROGRESS',
  INVALID_UNIT_CONVERSION: 'INVALID_UNIT_CONVERSION',
  RATE_LIMITED: 'RATE_LIMITED',
  DEPENDENCY_UNAVAILABLE: 'DEPENDENCY_UNAVAILABLE',
  RETRYABLE_LOCK_CONFLICT: 'RETRYABLE_LOCK_CONFLICT',
  COMMAND_ID_PAYLOAD_MISMATCH: 'COMMAND_ID_PAYLOAD_MISMATCH',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];
export const ErrorCodeSchema = z.enum([
  ERROR_CODES.VALIDATION_ERROR,
  ERROR_CODES.UNAUTHENTICATED,
  ERROR_CODES.TOKEN_EXPIRED,
  ERROR_CODES.FORBIDDEN,
  ERROR_CODES.NOT_FOUND,
  ERROR_CODES.INSUFFICIENT_STOCK,
  ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
  ERROR_CODES.INVALID_STATE_TRANSITION,
  ERROR_CODES.DUPLICATE_KEY,
  ERROR_CODES.VERSION_CONFLICT,
  ERROR_CODES.FILE_TOO_LARGE,
  ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
  ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
  ERROR_CODES.IDEMPOTENCY_IN_PROGRESS,
  ERROR_CODES.INVALID_UNIT_CONVERSION,
  ERROR_CODES.RATE_LIMITED,
  ERROR_CODES.DEPENDENCY_UNAVAILABLE,
  ERROR_CODES.RETRYABLE_LOCK_CONFLICT,
  ERROR_CODES.COMMAND_ID_PAYLOAD_MISMATCH,
  ERROR_CODES.INTERNAL_ERROR,
]);
