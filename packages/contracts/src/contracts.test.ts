import { describe, expect, it } from 'vitest';
import {
  CreateStaffInviteSchema,
  DecimalQuantitySchema,
  ERROR_CODES,
  LoginRequestSchema,
  NonNegativeMinorSchema,
  OUTBOX_EVENT_TYPES,
  ROLE_ENUM,
  SYNC_OUTCOME_ENUM,
  SyncCommandsBatchSchema,
  calculateLineAmounts,
  convertToBaseUnit,
  formatCommandId,
  parseCommandId,
  sumInvoiceLines,
} from './index.js';

describe('@kiranaos/contracts', () => {
  it('UT-01: calculates tax-exclusive line totals with half-up rounding', () => {
    // ₹10.00 * 1.5000 = 1500 paise; 5% (500 bps) -> 75 paise; total 1575 paise
    const line = calculateLineAmounts({
      unitPriceMinor: 1000n,
      qtyBaseScaled4: 15_000n,
      taxRateBps: 500,
      taxMode: 'EXCLUSIVE',
    });

    expect(line.grossMinor).toBe(1500n);
    expect(line.netMinor).toBe(1500n);
    expect(line.taxMinor).toBe(75n);
    expect(line.lineTotalMinor).toBe(1575n);

    // Half-up boundary: 100 paise * 50 bps (0.5%) = 0.5 paisa -> rounds to 1 paisa
    const halfUp = calculateLineAmounts({
      unitPriceMinor: 100n,
      qtyBaseScaled4: 10_000n,
      taxRateBps: 50,
      taxMode: 'EXCLUSIVE',
    });
    expect(halfUp.taxMinor).toBe(1n);
    expect(halfUp.lineTotalMinor).toBe(101n);
  });

  it('UT-02: calculates tax-inclusive MRP totals so net + tax === gross exactly', () => {
    // MRP ₹100.00 (10000 paise) at 18% (1800 bps): tax = 1525, net = 8475
    const line = calculateLineAmounts({
      unitPriceMinor: 10_000n,
      qtyBaseScaled4: 10_000n,
      taxRateBps: 1800,
      taxMode: 'INCLUSIVE',
    });

    expect(line.taxMinor).toBe(1525n);
    expect(line.netMinor).toBe(8475n);
    expect(line.netMinor + line.taxMinor).toBe(line.lineTotalMinor);
    expect(line.lineTotalMinor).toBe(10_000n);

    const invoice = sumInvoiceLines([line], 'INCLUSIVE');
    expect(invoice.totalAmountMinor).toBe(10_000n);
    expect(invoice.taxMinor).toBe(1525n);
  });

  it('UT-03: converts valid unit quantities to 4dp canonical base units', () => {
    expect(
      convertToBaseUnit({ inputQuantity: '500', factorToBase: '0.001000', allowFractional: true }),
    ).toEqual({
      baseScaled4: 5_000n,
      baseFormatted: '0.5000',
    });

    expect(
      convertToBaseUnit({ inputQuantity: '250', factorToBase: '0.001000', allowFractional: true }),
    ).toEqual({
      baseScaled4: 2_500n,
      baseFormatted: '0.2500',
    });

    expect(
      convertToBaseUnit({ inputQuantity: '1', factorToBase: '12.000000', allowFractional: false }),
    ).toEqual({
      baseScaled4: 120_000n,
      baseFormatted: '12.0000',
    });
  });

  it('UT-04: rejects fractional units on integer products and precision beyond 4dp', () => {
    expect(() =>
      convertToBaseUnit({ inputQuantity: '0.5', factorToBase: '1.000000', allowFractional: false }),
    ).toThrow(/not allowed/);

    expect(() =>
      convertToBaseUnit({
        inputQuantity: '0.3333',
        factorToBase: '0.100000',
        allowFractional: true,
      }),
    ).toThrow(/exceeds 4 decimal places/);
  });

  it('UT-09: parses and formats <deviceId>-<10-digit seq> command IDs', () => {
    expect(parseCommandId('dev_counter1-0000000123', 123)).toEqual({
      deviceId: 'dev_counter1',
      deviceSeq: 123,
    });
    expect(formatCommandId('dev_counter1', 123)).toBe('dev_counter1-0000000123');
    expect(() => parseCommandId('bad-0000000000')).toThrow();
    expect(() => parseCommandId('x-0000000001')).toThrow();
    expect(() => parseCommandId('dev_counter1-123')).toThrow();
    expect(() => parseCommandId('dev_counter1-0000000123', 124)).toThrow();
  });

  it('exports expected enums and validates auth and sync DTOs', () => {
    expect(ROLE_ENUM).toEqual(['OWNER', 'MANAGER', 'CASHIER', 'INVENTORY_CLERK', 'ACCOUNTANT']);
    expect(SYNC_OUTCOME_ENUM).toEqual(['APPLIED', 'DUPLICATE', 'CONFLICT', 'REJECTED']);
    expect(ERROR_CODES.INSUFFICIENT_STOCK).toBe('INSUFFICIENT_STOCK');

    const login = LoginRequestSchema.parse({
      email: 'cashier@lakshmi.example',
      password: 'KiranaDev123!',
    });
    expect(login.email).toBe('cashier@lakshmi.example');

    const batch = SyncCommandsBatchSchema.parse({
      deviceId: 'dev_counter1',
      storeId: '11111111-1111-4111-8111-111111111111',
      commands: [
        {
          commandId: 'dev_counter1-0000000001',
          deviceSeq: 1,
          type: 'CREATE_SALE',
          clientCreatedAt: '2026-12-22T12:00:00.000Z',
          payload: { items: [] },
        },
      ],
    });
    expect(batch.commands).toHaveLength(1);
    expect(Object.keys(OUTBOX_EVENT_TYPES)).toHaveLength(14);

    expect(() => DecimalQuantitySchema.parse('1'.repeat(20))).toThrow();
    expect(() => NonNegativeMinorSchema.parse(1_000_000_000_001)).toThrow();
    expect(() =>
      CreateStaffInviteSchema.parse({
        email: 'mgr@example.com',
        fullName: 'Mgr',
        role: 'MANAGER',
        storeId: null,
      }),
    ).toThrow();
    expect(() =>
      CreateStaffInviteSchema.parse({
        email: 'own@example.com',
        fullName: 'Owner',
        role: 'OWNER',
        storeId: '11111111-1111-4111-8111-111111111111',
      }),
    ).toThrow();
  });
});
