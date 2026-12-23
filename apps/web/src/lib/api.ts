import type { Role, StockAdjustmentReason, SyncResolutionAction } from '@kiranaos/contracts';
import type {
  AuthMembership,
  AuthOrganisation,
  AuthUser,
  CategoryDto,
  CreditLedgerEntryDto,
  CustomerDto,
  InventoryLedgerEntryDto,
  MoverRowDto,
  NotificationDto,
  ProductBatchDto,
  ProductDto,
  PurchaseOrderDto,
  ReconciliationRowDto,
  SaleDto,
  SalesReportSummary,
  StaffMemberDto,
  StockAdjustmentDraft,
  StockBalanceDto,
  StockTransferDto,
  StoreComparisonRowDto,
  StoreDto,
  SupplierDto,
  SyncCommandBatchOutcome,
  SyncConflictInfo,
  UnitConversionDto,
} from './types.js';

const API_BASE = '/api/v1';

let inMemoryAccessToken: string | null = null;
let refreshInFlight: Promise<string | null> | null = null;

export function setAccessToken(token: string | null): void {
  inMemoryAccessToken = token;
}

export function getAccessToken(): string | null {
  return inMemoryAccessToken;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;
  readonly requestId?: string;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
    requestId?: string,
  ) {
    super(message);
    this.name = 'ApiClientError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
  }
}

export interface AuthSessionResponse {
  accessToken: string;
  user: AuthUser;
  organisation: AuthOrganisation | null;
  memberships: AuthMembership[];
}

export async function refreshSessionToken(): Promise<AuthSessionResponse | null> {
  try {
    const res = await fetch(`${API_BASE}/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
      },
      body: '{}',
    });
    if (!res.ok) {
      setAccessToken(null);
      return null;
    }
    const data = (await res.json()) as AuthSessionResponse;
    setAccessToken(data.accessToken);
    return data;
  } catch {
    return null;
  }
}

async function getRefreshedAccessToken(): Promise<string | null> {
  if (!refreshInFlight) {
    refreshInFlight = refreshSessionToken()
      .then((res) => res?.accessToken ?? null)
      .finally(() => {
        refreshInFlight = null;
      });
  }
  return refreshInFlight;
}

export interface ApiFetchOptions extends RequestInit {
  idempotencyKey?: string;
  skipAuthRefresh?: boolean;
}

export async function apiFetch<T>(path: string, options: ApiFetchOptions = {}): Promise<T> {
  const { idempotencyKey, skipAuthRefresh = false, headers: customHeaders, ...rest } = options;

  const buildHeaders = (token: string | null): Record<string, string> => {
    const headers: Record<string, string> = {};
    if (rest.body && !(rest.body instanceof FormData)) {
      headers['Content-Type'] = 'application/json';
    }
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }
    if (customHeaders) {
      const merged = new Headers(customHeaders);
      merged.forEach((v, k) => {
        headers[k] = v;
      });
    }
    return headers;
  };

  let response = await fetch(`${API_BASE}${path}`, {
    ...rest,
    credentials: 'include',
    headers: buildHeaders(inMemoryAccessToken),
  });

  if (response.status === 401 && !skipAuthRefresh) {
    const nextToken = await getRefreshedAccessToken();
    if (nextToken) {
      response = await fetch(`${API_BASE}${path}`, {
        ...rest,
        credentials: 'include',
        headers: buildHeaders(nextToken),
      });
    }
  }

  if (!response.ok) {
    let code = 'INTERNAL_ERROR';
    let message = `Request failed (${response.status})`;
    let details: Record<string, unknown> | undefined;
    let requestId: string | undefined;

    try {
      const body = (await response.json()) as {
        error?: {
          code?: string;
          message?: string;
          details?: Record<string, unknown>;
          requestId?: string;
        };
      };
      if (body?.error) {
        code = body.error.code ?? code;
        message = body.error.message ?? message;
        details = body.error.details;
        requestId = body.error.requestId;
      }
    } catch {
      // Non-JSON response body
    }

    throw new ApiClientError(response.status, code, message, details, requestId);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

export function isNetworkError(err: unknown): boolean {
  if (err instanceof ApiClientError) return false;
  return err instanceof TypeError || (err instanceof Error && /network|fetch|offline/i.test(err.message));
}

export interface PageWrapper<T> {
  data: T[];
  page?: {
    nextCursor: string | null;
    hasMore: boolean;
  };
}

export const api = {
  login(body: { email: string; password: string; deviceId?: string }) {
    return apiFetch<AuthSessionResponse>('/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
      skipAuthRefresh: true,
    });
  },
  logout() {
    return apiFetch<{ ok: boolean }>('/auth/logout', {
      method: 'POST',
      body: '{}',
      skipAuthRefresh: true,
    });
  },
  me() {
    return apiFetch<Omit<AuthSessionResponse, 'accessToken'>>('/auth/me');
  },
  registerDevice(body: { storeId: string; deviceId: string; label: string }) {
    return apiFetch<{ id: string; deviceId: string; storeId: string }>('/auth/devices', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  listStores() {
    return apiFetch<{ data: StoreDto[] }>('/stores');
  },
  createStore(body: {
    code: string;
    name: string;
    address?: string;
    timezone?: string;
    allowNegativeStock?: boolean;
  }) {
    return apiFetch<StoreDto>('/stores', {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  updateStore(
    storeId: string,
    body: {
      name?: string;
      address?: string | null;
      allowNegativeStock?: boolean;
      active?: boolean;
    },
  ) {
    return apiFetch<StoreDto>(`/stores/${storeId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },
  listStaff() {
    return apiFetch<PageWrapper<StaffMemberDto>>('/staff');
  },
  inviteStaff(body: {
    email: string;
    fullName: string;
    role: Role;
    storeId: string | null;
  }) {
    return apiFetch<StaffMemberDto>('/staff/invites', {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  listCategories() {
    return apiFetch<PageWrapper<CategoryDto>>('/categories');
  },
  listSuppliers() {
    return apiFetch<PageWrapper<SupplierDto>>('/suppliers');
  },
  listProducts(params: {
    search?: string;
    barcode?: string;
    categoryId?: string;
    storeId?: string;
    active?: 'true' | 'false';
    cursor?: string;
    limit?: number;
  } = {}) {
    const qs = new URLSearchParams();
    if (params.search) qs.set('search', params.search);
    if (params.barcode) qs.set('barcode', params.barcode);
    if (params.categoryId) qs.set('categoryId', params.categoryId);
    if (params.storeId) qs.set('storeId', params.storeId);
    if (params.active) qs.set('active', params.active);
    if (params.cursor) qs.set('cursor', params.cursor);
    if (params.limit) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return apiFetch<PageWrapper<ProductDto>>(`/products${q ? `?${q}` : ''}`);
  },
  createProduct(body: {
    categoryId?: string | null;
    name: string;
    sku: string;
    barcode?: string | null;
    baseUnit: string;
    allowFractional: boolean;
    trackExpiry: boolean;
    costPriceMinor: number;
    sellingPriceMinor: number;
    taxRateBps: number;
    reorderLevel: string;
  }) {
    return apiFetch<ProductDto>('/products', {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  updateProduct(productId: string, body: Record<string, unknown>) {
    return apiFetch<ProductDto>(`/products/${productId}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },
  listPurchases(params: { storeId?: string; status?: string; cursor?: string } = {}) {
    const qs = new URLSearchParams();
    if (params.storeId) qs.set('storeId', params.storeId);
    if (params.status) qs.set('status', params.status);
    if (params.cursor) qs.set('cursor', params.cursor);
    const q = qs.toString();
    return apiFetch<PageWrapper<PurchaseOrderDto>>(`/purchases${q ? `?${q}` : ''}`);
  },
  createPurchaseOrder(body: {
    storeId: string;
    supplierId: string;
    status: 'DRAFT' | 'ORDERED';
    notes?: string;
    items: Array<{
      productId: string;
      inputUnit: string;
      inputQuantity: string;
      unitCostMinor: number;
      taxRateBps: number;
    }>;
  }) {
    return apiFetch<PurchaseOrderDto>('/purchases', {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  receivePurchase(
    purchaseId: string,
    body: {
      storeId: string;
      invoiceNumber?: string;
      invoiceFileId?: string;
      items: Array<{
        productId: string;
        inputUnit: string;
        inputQuantity: string;
        unitCostMinor: number;
        batchNumber: string;
        expiresAt?: string | null;
      }>;
    },
  ) {
    return apiFetch<{
      receiptId: string;
      purchaseOrderId: string;
      purchaseStatus: string;
      totalAmountMinor: number;
    }>(`/purchases/${purchaseId}/receive`, {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  uploadInvoiceFile(storeId: string, file: File) {
    const form = new FormData();
    form.append('storeId', storeId);
    form.append('file', file);
    return apiFetch<{
      id: string;
      objectKey: string;
      mimeType: string;
      sizeBytes: number;
      downloadUrl: string;
    }>('/files/invoices', {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: form,
    });
  },
  getFileDownloadUrl(fileId: string) {
    return apiFetch<{
      id: string;
      objectKey: string;
      mimeType: string;
      downloadUrl: string;
    }>(`/files/${encodeURIComponent(fileId)}`);
  },
  getProductInventory(productId: string, storeId: string) {
    return apiFetch<{
      balance: StockBalanceDto;
      batches: ProductBatchDto[];
      recentLedger: InventoryLedgerEntryDto[];
    }>(`/inventory/${productId}?storeId=${encodeURIComponent(storeId)}`);
  },
  listLowStock(storeId: string) {
    return apiFetch<PageWrapper<StockBalanceDto>>(
      `/inventory/low-stock?storeId=${encodeURIComponent(storeId)}`,
    );
  },
  listExpiring(storeId: string, days = 30) {
    return apiFetch<PageWrapper<ProductBatchDto>>(
      `/inventory/expiring?storeId=${encodeURIComponent(storeId)}&days=${days}&includeExpired=true`,
    );
  },
  listInventoryLedger(params: { storeId: string; productId?: string; eventType?: string }) {
    const qs = new URLSearchParams({ storeId: params.storeId });
    if (params.productId) qs.set('productId', params.productId);
    if (params.eventType) qs.set('eventType', params.eventType);
    return apiFetch<PageWrapper<InventoryLedgerEntryDto>>(`/inventory/ledger?${qs.toString()}`);
  },
  createStockAdjustment(body: StockAdjustmentDraft) {
    return apiFetch<{ id: string; adjustmentId: string }>('/stock-adjustments', {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  listTransfers(storeId?: string) {
    const q = storeId ? `?storeId=${encodeURIComponent(storeId)}` : '';
    return apiFetch<PageWrapper<StockTransferDto>>(`/stock-transfers${q}`);
  },
  createTransfer(body: {
    fromStoreId: string;
    toStoreId: string;
    notes?: string;
    items: Array<{ productId: string; quantityRequested: string }>;
  }) {
    return apiFetch<StockTransferDto>('/stock-transfers', {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  dispatchTransfer(transferId: string) {
    return apiFetch<StockTransferDto>(`/stock-transfers/${transferId}/dispatch`, {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: '{}',
    });
  },
  receiveTransfer(
    transferId: string,
    items: Array<{ transferItemId: string; quantityReceived: string }>,
  ) {
    return apiFetch<StockTransferDto>(`/stock-transfers/${transferId}/receive`, {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify({ items }),
    });
  },
  getReconciliation(storeId?: string) {
    const q = storeId ? `?storeId=${encodeURIComponent(storeId)}` : '';
    return apiFetch<{ storeId: string | null; driftCount: number; drifts: ReconciliationRowDto[] }>(
      `/inventory/reconciliation${q}`,
    );
  },
  repairReconciliation(body: {
    storeId: string;
    productId: string;
    direction: 'ALIGN_BALANCE_TO_LEDGER' | 'LEDGER_CORRECTION_TO_COUNT';
    countedQuantity?: string;
    reason: string;
  }) {
    return apiFetch<{ ok: boolean }>('/inventory/reconciliation/repair', {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  createSale(
    body: {
      storeId: string;
      customerId?: string | null;
      paymentMethod: string;
      amountPaidMinor: number;
      items: Array<{
        productId: string;
        inputUnit: string;
        inputQuantity: string;
        discountMinor?: number;
      }>;
    },
    idempotencyKey = crypto.randomUUID(),
  ) {
    return apiFetch<SaleDto>('/sales', {
      method: 'POST',
      idempotencyKey,
      body: JSON.stringify(body),
    });
  },
  listSales(params: { storeId?: string; limit?: number } = {}) {
    const qs = new URLSearchParams();
    if (params.storeId) qs.set('storeId', params.storeId);
    if (params.limit) qs.set('limit', String(params.limit));
    const q = qs.toString();
    return apiFetch<PageWrapper<SaleDto>>(`/sales${q ? `?${q}` : ''}`);
  },
  voidSale(saleId: string, reason: string) {
    return apiFetch<SaleDto>(`/sales/${encodeURIComponent(saleId)}/void`, {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify({ reason }),
    });
  },
  listCustomers(search?: string) {
    const q = search ? `?search=${encodeURIComponent(search)}` : '';
    return apiFetch<PageWrapper<CustomerDto>>(`/customers${q}`);
  },
  createCustomer(body: {
    name: string;
    phone?: string;
    address?: string;
    creditLimitMinor: number;
  }) {
    return apiFetch<CustomerDto>('/customers', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  getCustomerLedger(customerId: string) {
    return apiFetch<PageWrapper<CreditLedgerEntryDto>>(`/customers/${customerId}/ledger`);
  },
  recordCreditPayment(
    customerId: string,
    body: {
      storeId: string;
      amountMinor: number;
      method: 'CASH' | 'DIGITAL_MOCK';
      referenceNote?: string;
    },
  ) {
    return apiFetch<{
      paymentId: string;
      creditEntryId: string;
      balanceAfterMinor: number;
    }>(`/customers/${customerId}/payments`, {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  pushSyncCommands(body: {
    deviceId: string;
    storeId: string;
    commands: Array<{
      commandId: string;
      deviceSeq: number;
      type: string;
      clientCreatedAt: string;
      payload: Record<string, unknown>;
    }>;
  }) {
    return apiFetch<{
      results: SyncCommandBatchOutcome[];
      syncCursor?: string;
    }>('/sync/commands', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },
  pullSyncChanges(storeId: string, cursor?: string | null) {
    const qs = new URLSearchParams({ storeId, limit: '200' });
    if (cursor) qs.set('cursor', cursor);
    return apiFetch<{
      products?: ProductDto[];
      unitConversions?: Array<UnitConversionDto & { productId: string }>;
      stockBalances?: StockBalanceDto[];
      customers?: CustomerDto[];
      page?: { nextCursor: string | null; hasMore: boolean };
      serverTime?: string;
    }>(`/sync/changes?${qs.toString()}`);
  },
  listSyncConflicts(storeId?: string) {
    const qs = new URLSearchParams({ status: 'CONFLICT', limit: '50' });
    if (storeId) qs.set('storeId', storeId);
    return apiFetch<
      PageWrapper<{
        id: string;
        commandId: string;
        deviceId: string;
        deviceSeq: number;
        storeId: string;
        commandType: string;
        payloadJson: Record<string, unknown>;
        conflictJson: SyncConflictInfo | null;
        receivedAt: string;
      }>
    >(`/sync/conflicts?${qs.toString()}`);
  },
  resolveSyncConflict(
    commandId: string,
    body: {
      action: SyncResolutionAction;
      reason?: string;
      adjustedItems?: Array<{
        productId: string;
        inputUnit: string;
        inputQuantity: string;
        discountMinor?: number;
      }>;
    },
  ) {
    return apiFetch<{
      status: string;
      result?: Record<string, unknown>;
      resultJson?: Record<string, unknown>;
    }>(`/sync/conflicts/${encodeURIComponent(commandId)}/resolve`, {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  getSalesReport(params: { storeId?: string; from?: string; to?: string } = {}) {
    const qs = new URLSearchParams();
    if (params.storeId) qs.set('storeId', params.storeId);
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    const q = qs.toString();
    return apiFetch<SalesReportSummary>(`/reports/sales${q ? `?${q}` : ''}`);
  },
  getMoversReport(params: { storeId?: string; from?: string; to?: string } = {}) {
    const qs = new URLSearchParams();
    if (params.storeId) qs.set('storeId', params.storeId);
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    const q = qs.toString();
    return apiFetch<{ fastMovers: MoverRowDto[]; slowMovers: MoverRowDto[] }>(
      `/reports/movers${q ? `?${q}` : ''}`,
    );
  },
  getStoreComparisonReport() {
    return apiFetch<{ data: StoreComparisonRowDto[] }>('/reports/store-comparison');
  },
  exportReportCsv(body: {
    reportType: 'SALES' | 'INVENTORY' | 'CREDIT_AGING' | 'LEDGER';
    storeId?: string;
    from?: string;
    to?: string;
  }) {
    return apiFetch<{ exportJobId: string; jobId: string; status: string }>('/reports/exports', {
      method: 'POST',
      idempotencyKey: crypto.randomUUID(),
      body: JSON.stringify(body),
    });
  },
  getExportStatus(jobId: string) {
    return apiFetch<{
      exportJobId: string;
      jobId: string;
      status: string;
      fileId: string | null;
      downloadUrl: string | null;
    }>(`/reports/exports/${encodeURIComponent(jobId)}`);
  },
  listNotifications(unreadOnly = false) {
    const q = unreadOnly ? '?unreadOnly=true' : '';
    return apiFetch<PageWrapper<NotificationDto>>(`/notifications${q}`);
  },
  markNotificationRead(id: string) {
    return apiFetch<{ ok: boolean }>(`/notifications/${id}/read`, {
      method: 'PATCH',
      body: '{}',
    });
  },
};

export type StockAdjustmentReasonType = StockAdjustmentReason;
