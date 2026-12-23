/* global __ENV, __VU */
import http from 'k6/http';
import { check } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3001';
const DEMO_PW = __ENV.SEED_DEMO_PASSWORD || 'KiranaDev123!';

export const options = {
  vus: 20,
  iterations: 20,
  thresholds: {
    http_req_duration: ['p(95)<500'],
    checks: ['rate==1'],
  },
};

export function setup() {
  const loginRes = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({ email: 'owner@lakshmi.example', password: DEMO_PW }),
    { headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' } },
  );
  check(loginRes, { 'owner login ok': (r) => r.status === 200 });
  const token = loginRes.json('accessToken') || '';
  const storeId = '20000000-0000-4000-8000-000000000001';
  const catId = '40000000-0000-4000-8000-000000000001';
  const now = Date.now();
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Origin: 'http://localhost:5173',
  };

  const prodRes = http.post(
    `${BASE_URL}/api/v1/products`,
    JSON.stringify({
      categoryId: catId,
      name: `k6 Contention Rice Pack ${now}`,
      sku: `K6-RACE-${now}`,
      baseUnit: 'pcs',
      allowFractional: false,
      trackExpiry: false,
      costPriceMinor: 5000,
      sellingPriceMinor: 6000,
      taxRateBps: 0,
      reorderLevel: '1',
    }),
    { headers },
  );
  check(prodRes, { 'product created': (r) => r.status === 201 || r.status === 200 });
  const productId = prodRes.json('id');

  const adjRes = http.post(
    `${BASE_URL}/api/v1/stock-adjustments`,
    JSON.stringify({
      storeId,
      reasonCode: 'OPENING_STOCK',
      notes: 'k6 single item setup',
      items: [{ productId, quantityDelta: '1' }],
    }),
    { headers: { ...headers, 'Idempotency-Key': `k6-adj-${now}` } },
  );
  check(adjRes, { 'stock seeded 1 unit': (r) => r.status === 201 || r.status === 200 });

  return { token, storeId, productId, headers };
}

export default function (data) {
  if (!data.productId) return;
  const res = http.post(
    `${BASE_URL}/api/v1/sales`,
    JSON.stringify({
      storeId: data.storeId,
      paymentMethod: 'CASH',
      amountPaidMinor: 6300,
      items: [{ productId: data.productId, inputQuantity: '1', inputUnit: 'pcs', discountMinor: 0 }],
    }),
    {
      headers: {
        Authorization: `Bearer ${data.token}`,
        'Content-Type': 'application/json',
        Origin: 'http://localhost:5173',
        'Idempotency-Key': `k6-sale-${__VU}-${Date.now()}`,
      },
    },
  );
  check(res, {
    'expected 201 or 409 (zero negative stock / 5xx)': (r) => r.status === 201 || r.status === 409,
  });
}

export function teardown(data) {
  if (!data.productId) return;
  const invRes = http.get(
    `${BASE_URL}/api/v1/inventory/${data.productId}?storeId=${data.storeId}`,
    { headers: { Authorization: `Bearer ${data.token}` } },
  );
  check(invRes, {
    'post-contention inventory balance == 0': (r) => {
      if (r.status !== 200) return false;
      const qty = Number(r.json('balance.quantityOnHand'));
      return Number.isFinite(qty) && qty === 0;
    },
  });
}
