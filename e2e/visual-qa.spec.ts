import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect, type Page } from '@playwright/test';

const SAVE_SCREENSHOTS = process.env.SAVE_SCREENSHOTS === '1';

function collectErrors(page: Page, options?: { allowUnauth401?: boolean }) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      if (options?.allowUnauth401 && text.includes('status of 401')) return;
      consoleErrors.push(text);
    }
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  return { consoleErrors, pageErrors };
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => {
    const culprits: string[] = [];
    for (const el of document.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.right > window.innerWidth + 1) {
        culprits.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 40)}:${Math.round(r.right)}`);
        if (culprits.length >= 5) break;
      }
    }
    return {
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
      culprits,
    };
  });
  expect(overflow.scrollWidth, `Overflow culprits: ${overflow.culprits.join(', ')}`).toBeLessThanOrEqual(
    overflow.innerWidth,
  );
}

async function mockKiranaApi(page: Page) {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const orgId = '10000000-0000-4000-8000-000000000001';
  const storeId = '20000000-0000-4000-8000-000000000001';
  const userId = '30000000-0000-4000-8000-000000000002';
  const prodId = '70000000-0000-4000-8000-000000000001';
  const custId = '60000000-0000-4000-8000-000000000001';
  const nowIso = new Date().toISOString();

  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api\/v1/, '');

    if (path === '/auth/refresh') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accessToken: 'mock-access-token',
          user: { id: userId, email: 'owner@lakshmi.example', fullName: 'Lakshmi Owner', phone: null, isPlatformAdmin: false, status: 'ACTIVE' },
          organisation: { id: orgId, name: 'Lakshmi Mart', slug: 'lakshmi-mart', currency: 'INR', taxMode: 'INCLUSIVE', timezone: 'Asia/Kolkata', status: 'ACTIVE' },
          memberships: [{ id: 'm1', organisationId: orgId, storeId: null, role: 'OWNER', status: 'ACTIVE' }],
        }),
      });
    }
    if (path === '/stores') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [{ id: storeId, organisationId: orgId, code: 'MAIN', name: 'Main Bazaar Flagship', address: '12 Main Bazaar', timezone: 'Asia/Kolkata', allowNegativeStock: false, active: true }],
        }),
      });
    }
    if (path === '/products') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [
            {
              id: prodId,
              categoryId: 'c1',
              categoryName: 'Staples & Grains',
              name: 'Sona Masoori Rice',
              sku: 'LAK-RICE-01',
              barcode: '8901000000011',
              baseUnit: 'kg',
              allowFractional: true,
              trackExpiry: false,
              costPriceMinor: 5200,
              sellingPriceMinor: 6400,
              taxRateBps: 500,
              reorderLevel: '10.0000',
              active: true,
              quantityOnHand: '85.0000',
              quantityReserved: '0.0000',
              unitConversions: [],
            },
          ],
          page: { nextCursor: null, hasMore: false },
        }),
      });
    }
    if (path === '/categories') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [{ id: 'c1', name: 'Staples & Grains', slug: 'staples' }] }) });
    }
    if (path === '/suppliers') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [{ id: 's1', name: 'Gupta Wholesale' }] }) });
    }
    if (path === '/customers') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          data: [{ id: custId, name: 'Ramesh Kirana Credit', phone: '+919800000001', address: 'Ward 4', creditLimitMinor: 500000, currentBalanceMinor: 120000 }],
          page: { nextCursor: null, hasMore: false },
        }),
      });
    }
    if (path === `/customers/${custId}/ledger`) {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [], page: { nextCursor: null, hasMore: false } }) });
    }
    if (path === `/inventory/${prodId}`) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          product: { id: prodId, name: 'Sona Masoori Rice', sku: 'LAK-RICE-01', baseUnit: 'kg' },
          balance: { storeId, productId: prodId, quantityOnHand: '85.0000', quantityReserved: '0.0000', version: 1 },
          batches: [],
          recentLedger: [],
        }),
      });
    }
    if (path === '/reports/sales') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          storeId,
          totalRevenueMinor: 128000,
          totalDiscountMinor: 0,
          totalTaxMinor: 6095,
          saleCount: 14,
          voidCount: 0,
          creditIssuedMinor: 25000,
          daily: [{ date: nowIso.slice(0, 10), revenueMinor: 128000, saleCount: 14 }],
          byPaymentMethod: [],
        }),
      });
    }
    if (path === '/reports/movers') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ fastMovers: [], slowMovers: [], data: [] }) });
    }
    if (path === '/reports/store-comparison') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [{ storeId, storeName: 'Main Bazaar Flagship', code: 'MAIN', saleCount: 14, revenueMinor: 128000, lowStockCount: 0 }] }) });
    }
    if (path === '/sync/conflicts' || path === '/notifications' || path === '/purchases' || path === '/sales' || path === '/staff' || path === '/inventory/low-stock' || path === '/inventory/expiring' || path === '/inventory/ledger' || path === '/stock-transfers') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [], page: { nextCursor: null, hasMore: false } }) });
    }
    if (path === '/sync/changes') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ products: [], stockBalances: [], customers: [], unitConversions: [], page: { nextCursor: null, hasMore: false }, serverTime: nowIso }) });
    }

    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
}

test.describe('KiranaOS Visual & Responsive QA', () => {
  test('renders public landing and login pages cleanly on desktop and mobile', async ({ page }) => {
    await page.route('**/api/v1/auth/refresh', (route) =>
      route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":{"code":"UNAUTHORIZED"}}' }),
    );
    const { consoleErrors, pageErrors } = collectErrors(page, { allowUnauth401: true });
    if (SAVE_SCREENSHOTS) mkdirSync('screenshots/desktop', { recursive: true });

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await assertNoHorizontalOverflow(page);
    if (SAVE_SCREENSHOTS) await page.screenshot({ path: join('screenshots/desktop', 'landing.png') });

    await page.goto('/login');
    await expect(page.getByRole('button', { name: 'Sign In' })).toBeVisible();
    await assertNoHorizontalOverflow(page);

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await assertNoHorizontalOverflow(page);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('renders authenticated retail screens cleanly without errors or overflow', async ({ page }) => {
    const { consoleErrors, pageErrors } = collectErrors(page);
    await mockKiranaApi(page);

    await page.setViewportSize({ width: 1280, height: 800 });
    for (const route of ['/pos', '/products', '/purchases', '/inventory', '/credit', '/reports', '/stores', '/notifications']) {
      await page.goto(route);
      await expect(page.locator('h1, h2').first()).toBeVisible();
      await assertNoHorizontalOverflow(page);
    }

    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto('/pos');
    await expect(page.locator('h1, h2').first()).toBeVisible();
    await assertNoHorizontalOverflow(page);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });
});
