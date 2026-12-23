import {
  calculateLineAmounts,
  convertToBaseUnit,
  sumInvoiceLines,
  type TaxMode,
} from '@kiranaos/contracts';

/**
 * Formats integer minor units (paise) into Indian Rupee string without float drift.
 * Example: 5250 -> "₹52.50", 12500000 -> "₹1,25,000.00"
 */
export function formatINR(minor: number | bigint | null | undefined): string {
  if (minor === null || minor === undefined) {
    return '₹0.00';
  }
  const value = typeof minor === 'bigint' ? minor : BigInt(Math.round(minor));
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const rupees = abs / 100n;
  const paise = (abs % 100n).toString().padStart(2, '0');
  const grouped = formatIndianInteger(rupees.toString());
  return `${negative ? '-' : ''}₹${grouped}.${paise}`;
}

function formatIndianInteger(digits: string): string {
  if (digits.length <= 3) return digits;
  const lastThree = digits.slice(-3);
  const rest = digits.slice(0, -3);
  const paired = rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${paired},${lastThree}`;
}

/**
 * Parses a decimal Rupee string ("52.50", "100") to exact integer minor units (paise).
 */
export function parseRupeesToMinor(input: string): number {
  const trimmed = input.trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(trimmed)) {
    throw new Error('Enter a valid non-negative amount with up to 2 decimal places.');
  }
  const [whole = '0', frac = ''] = trimmed.split('.');
  return Number(whole) * 100 + Number(frac.padEnd(2, '0'));
}

export function formatQty(value: string | number | null | undefined, unit?: string): string {
  if (value === null || value === undefined || value === '') {
    return unit ? `0 ${unit}` : '0';
  }
  const str = String(value).trim();
  const normalized = str.includes('.') ? str.replace(/\.?0+$/, '') : str;
  const out = normalized === '' || normalized === '-' ? '0' : normalized;
  return unit ? `${out} ${unit}` : out;
}

export function formatFixed4(value: string | number | null | undefined): string {
  const num = Number(value ?? 0);
  if (!Number.isFinite(num)) return '0.0000';
  return num.toFixed(4);
}

export function formatDateShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

export function formatDateTimeShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function getExpiryState(
  expiresAt: string | null | undefined,
  now = new Date(),
): 'NONE' | 'EXPIRED' | 'EXPIRING_SOON' | 'OK' {
  if (!expiresAt) return 'NONE';
  const todayStr = now.toISOString().slice(0, 10);
  if (expiresAt <= todayStr) return 'EXPIRED';
  const diffMs = new Date(`${expiresAt}T00:00:00Z`).getTime() - new Date(`${todayStr}T00:00:00Z`).getTime();
  const diffDays = Math.ceil(diffMs / 86_400_000);
  if (diffDays <= 14) return 'EXPIRING_SOON';
  return 'OK';
}

export interface PosEstimateLineInput {
  unitPriceMinor: number;
  taxRateBps: number;
  inputQuantity: string;
  factorToBase: string;
  allowFractional: boolean;
  discountMinor?: number;
}

export interface PosEstimateResult {
  subtotalMinor: number;
  discountMinor: number;
  taxMinor: number;
  totalAmountMinor: number;
  lines: Array<{
    netMinor: number;
    taxMinor: number;
    lineTotalMinor: number;
  }>;
}

/**
 * Computes client-side POS estimate mirroring packages/contracts BigInt rounding.
 * Server remains authoritative on commit.
 */
export function calculatePosEstimate(
  items: readonly PosEstimateLineInput[],
  taxMode: TaxMode,
): PosEstimateResult {
  if (items.length === 0) {
    return {
      subtotalMinor: 0,
      discountMinor: 0,
      taxMinor: 0,
      totalAmountMinor: 0,
      lines: [],
    };
  }

  const calculated = items.map((item) => {
    const converted = convertToBaseUnit({
      inputQuantity: item.inputQuantity,
      factorToBase: item.factorToBase,
      allowFractional: item.allowFractional,
    });
    return calculateLineAmounts({
      unitPriceMinor: BigInt(item.unitPriceMinor),
      qtyBaseScaled4: converted.baseScaled4,
      discountMinor: BigInt(item.discountMinor ?? 0),
      taxRateBps: item.taxRateBps,
      taxMode,
    });
  });

  const totals = sumInvoiceLines(calculated, taxMode);
  return {
    subtotalMinor: Number(totals.subtotalMinor),
    discountMinor: Number(totals.discountMinor),
    taxMinor: Number(totals.taxMinor),
    totalAmountMinor: Number(totals.totalAmountMinor),
    lines: calculated.map((l) => ({
      netMinor: Number(l.netMinor),
      taxMinor: Number(l.taxMinor),
      lineTotalMinor: Number(l.lineTotalMinor),
    })),
  };
}
