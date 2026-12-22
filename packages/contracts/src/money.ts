import { ERROR_CODES, type TaxMode } from './enums.js';

export const QTY_SCALE = 10_000n;
export const FACTOR_SCALE = 1_000_000n;
export const BPS_SCALE = 10_000n;
export const MAX_DEVICE_SEQ = 9_999_999_999;

export class ContractDomainError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ContractDomainError';
    this.code = code;
  }
}

export class InvalidUnitConversionError extends ContractDomainError {
  constructor(message: string) {
    super(ERROR_CODES.INVALID_UNIT_CONVERSION, message);
    this.name = 'InvalidUnitConversionError';
  }
}

export class InvalidMoneyInputError extends ContractDomainError {
  constructor(message: string) {
    super(ERROR_CODES.VALIDATION_ERROR, message);
    this.name = 'InvalidMoneyInputError';
  }
}

/**
 * Parses a non-negative decimal string with up to `maxDecimals` fractional digits
 * into an exact BigInt scaled by `10^maxDecimals`.
 */
export function parseScaledDecimal(input: string, maxDecimals: number): bigint {
  const trimmed = input.trim();
  const pattern = new RegExp(`^\\d+(?:\\.\\d{1,${maxDecimals}})?$`);
  if (!pattern.test(trimmed)) {
    throw new InvalidUnitConversionError(
      `Invalid decimal "${input}": expected non-negative number with at most ${maxDecimals} decimal places.`,
    );
  }

  const parts = trimmed.split('.');
  const wholePart = parts[0] ?? '0';
  const fracPart = (parts[1] ?? '').padEnd(maxDecimals, '0');
  const scale = 10n ** BigInt(maxDecimals);
  return BigInt(wholePart) * scale + BigInt(fracPart || '0');
}

export function parseQuantity4(input: string, options: { allowZero?: boolean } = {}): bigint {
  const scaled = parseScaledDecimal(input, 4);
  if (!options.allowZero && scaled <= 0n) {
    throw new InvalidUnitConversionError('Quantity must be strictly greater than zero.');
  }
  return scaled;
}

export function formatScaled4(scaled: bigint): string {
  const sign = scaled < 0n ? '-' : '';
  const abs = scaled < 0n ? -scaled : scaled;
  const whole = abs / QTY_SCALE;
  const frac = (abs % QTY_SCALE).toString().padStart(4, '0');
  return `${sign}${whole.toString()}.${frac}`;
}

export interface ConvertToBaseUnitInput {
  inputQuantity: string;
  factorToBase: string;
  allowFractional: boolean;
}

export interface ConvertToBaseUnitResult {
  baseScaled4: bigint;
  baseFormatted: string;
}

/**
 * Converts a quantity in an input unit into canonical `NUMERIC(18,4)` base units.
 * Rejects non-terminating conversions beyond 4 decimal places or fractional results when disallowed.
 */
export function convertToBaseUnit(input: ConvertToBaseUnitInput): ConvertToBaseUnitResult {
  const qtyScaled4 = parseQuantity4(input.inputQuantity);
  const factorScaled6 = parseScaledDecimal(input.factorToBase, 6);
  if (factorScaled6 <= 0n) {
    throw new InvalidUnitConversionError('Unit conversion factor must be greater than zero.');
  }

  const rawScaled10 = qtyScaled4 * factorScaled6;
  if (rawScaled10 % FACTOR_SCALE !== 0n) {
    throw new InvalidUnitConversionError(
      `Conversion "${input.inputQuantity}" * "${input.factorToBase}" exceeds 4 decimal places.`,
    );
  }

  const baseScaled4 = rawScaled10 / FACTOR_SCALE;
  if (baseScaled4 <= 0n) {
    throw new InvalidUnitConversionError('Converted base quantity must be greater than zero.');
  }

  if (!input.allowFractional && baseScaled4 % QTY_SCALE !== 0n) {
    throw new InvalidUnitConversionError(
      `Fractional base quantity ${formatScaled4(baseScaled4)} is not allowed for this product.`,
    );
  }

  return {
    baseScaled4,
    baseFormatted: formatScaled4(baseScaled4),
  };
}

export interface CalculateLineAmountsInput {
  unitPriceMinor: bigint;
  qtyBaseScaled4: bigint;
  discountMinor?: bigint;
  taxRateBps: number;
  taxMode: TaxMode;
}

export interface LineAmountsResult {
  grossMinor: bigint;
  discountMinor: bigint;
  netMinor: bigint;
  taxMinor: bigint;
  lineTotalMinor: bigint;
}

/**
 * Computes exact minor-unit line totals using BigInt and per-line commercial half-up rounding.
 */
export function calculateLineAmounts(input: CalculateLineAmountsInput): LineAmountsResult {
  const { unitPriceMinor, qtyBaseScaled4, discountMinor = 0n, taxRateBps, taxMode } = input;

  if (unitPriceMinor < 0n) {
    throw new InvalidMoneyInputError('unitPriceMinor must be >= 0.');
  }
  if (qtyBaseScaled4 <= 0n) {
    throw new InvalidMoneyInputError('qtyBaseScaled4 must be > 0.');
  }
  if (discountMinor < 0n) {
    throw new InvalidMoneyInputError('discountMinor must be >= 0.');
  }
  if (!Number.isInteger(taxRateBps) || taxRateBps < 0 || taxRateBps > 10_000) {
    throw new InvalidMoneyInputError('taxRateBps must be an integer between 0 and 10000.');
  }

  // Half-up division by QTY_SCALE (10_000n)
  const rawGross = (unitPriceMinor * qtyBaseScaled4 + QTY_SCALE / 2n) / QTY_SCALE;
  if (discountMinor > rawGross) {
    throw new InvalidMoneyInputError('discountMinor cannot exceed line gross amount.');
  }

  const discountedBase = rawGross - discountMinor;
  const bps = BigInt(taxRateBps);

  if (taxMode === 'EXCLUSIVE') {
    const netMinor = discountedBase;
    const taxMinor = (netMinor * bps + BPS_SCALE / 2n) / BPS_SCALE;
    const lineTotalMinor = netMinor + taxMinor;
    return {
      grossMinor: rawGross,
      discountMinor,
      netMinor,
      taxMinor,
      lineTotalMinor,
    };
  }

  // INCLUSIVE: MRP already includes tax; extract tax half-up so net + tax === discountedBase
  const denom = BPS_SCALE + bps;
  const taxMinor = (discountedBase * bps + denom / 2n) / denom;
  const netMinor = discountedBase - taxMinor;
  return {
    grossMinor: rawGross,
    discountMinor,
    netMinor,
    taxMinor,
    lineTotalMinor: discountedBase,
  };
}

export interface InvoiceTotalsResult {
  subtotalMinor: bigint;
  discountMinor: bigint;
  taxMinor: bigint;
  totalAmountMinor: bigint;
}

export function sumInvoiceLines(
  lines: readonly LineAmountsResult[],
  taxMode: TaxMode,
): InvoiceTotalsResult {
  let subtotalMinor = 0n;
  let discountMinor = 0n;
  let taxMinor = 0n;
  let totalAmountMinor = 0n;

  for (const line of lines) {
    subtotalMinor += taxMode === 'EXCLUSIVE' ? line.grossMinor : line.grossMinor;
    discountMinor += line.discountMinor;
    taxMinor += line.taxMinor;
    totalAmountMinor += line.lineTotalMinor;
  }

  return { subtotalMinor, discountMinor, taxMinor, totalAmountMinor };
}

const COMMAND_ID_REGEX = /^([a-z0-9_]{3,40})-(\d{10})$/;

export interface ParsedCommandId {
  deviceId: string;
  deviceSeq: number;
}

export function parseCommandId(commandId: string, expectedDeviceSeq?: number): ParsedCommandId {
  const match = COMMAND_ID_REGEX.exec(commandId);
  if (!match) {
    throw new ContractDomainError(
      ERROR_CODES.VALIDATION_ERROR,
      `Invalid commandId "${commandId}": expected <deviceId>-<10-digit seq>.`,
    );
  }
  const deviceId = match[1]!;
  const seqStr = match[2]!;
  const deviceSeq = Number(seqStr);

  if (!Number.isSafeInteger(deviceSeq) || deviceSeq < 1 || deviceSeq > MAX_DEVICE_SEQ) {
    throw new ContractDomainError(
      ERROR_CODES.VALIDATION_ERROR,
      `Invalid sequence in commandId "${commandId}": must be between 1 and ${MAX_DEVICE_SEQ}.`,
    );
  }

  if (expectedDeviceSeq !== undefined && deviceSeq !== expectedDeviceSeq) {
    throw new ContractDomainError(
      ERROR_CODES.VALIDATION_ERROR,
      `commandId sequence ${deviceSeq} does not match deviceSeq ${expectedDeviceSeq}.`,
    );
  }

  return { deviceId, deviceSeq };
}

export function formatCommandId(deviceId: string, deviceSeq: number): string {
  if (!/^[a-z0-9_]{3,40}$/.test(deviceId)) {
    throw new ContractDomainError(ERROR_CODES.VALIDATION_ERROR, `Invalid deviceId "${deviceId}".`);
  }
  if (!Number.isInteger(deviceSeq) || deviceSeq < 1 || deviceSeq > MAX_DEVICE_SEQ) {
    throw new ContractDomainError(ERROR_CODES.VALIDATION_ERROR, `Invalid deviceSeq ${deviceSeq}.`);
  }
  return `${deviceId}-${String(deviceSeq).padStart(10, '0')}`;
}
