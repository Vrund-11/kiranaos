/* global __ENV */
import http from 'k6/http';
import { check, sleep } from 'k6';

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3001';
const DEMO_PW = __ENV.SEED_DEMO_PASSWORD || 'KiranaDev123!';

export const options = {
  vus: Number(__ENV.VUS || 5),
  duration: __ENV.DURATION || '10s',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500'],
  },
};

export function setup() {
  const res = http.post(
    `${BASE_URL}/api/v1/auth/login`,
    JSON.stringify({
      email: 'manager@lakshmi.example',
      password: DEMO_PW,
    }),
    { headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:5173' } },
  );
  check(res, { 'login ok': (r) => r.status === 200 });
  const token = res.json('accessToken') || '';
  return { token, storeId: '20000000-0000-4000-8000-000000000001' };
}

export default function (data) {
  const headers = { Authorization: `Bearer ${data.token}` };

  const h = http.get(`${BASE_URL}/api/v1/health`);
  check(h, { 'health 200': (r) => r.status === 200 });

  const prods = http.get(`${BASE_URL}/api/v1/products?storeId=${data.storeId}&limit=20`, { headers });
  check(prods, { 'products 200': (r) => r.status === 200 });

  const rep = http.get(`${BASE_URL}/api/v1/reports/sales?storeId=${data.storeId}`, { headers });
  check(rep, { 'reports 200': (r) => r.status === 200 });

  sleep(0.2);
}
