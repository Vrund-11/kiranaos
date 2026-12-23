import AxeBuilder from '@axe-core/playwright';
import { test, expect, type Page } from '@playwright/test';

async function setupMockSession(page: Page) {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  const orgId = '10000000-0000-4000-8000-000000000001';
  const storeId = '20000000-0000-4000-8000-000000000001';
  const userId = '30000000-0000-4000-8000-000000000002';

  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api\/v1/, '');
    if (path === '/auth/refresh') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accessToken: 'mock-access-token',
          user: { id: userId, email: 'owner@lakshmi.example', fullName: 'A11y Owner', phone: null, isPlatformAdmin: false, status: 'ACTIVE' },
          organisation: { id: orgId, name: 'Lakshmi Mart', slug: 'lakshmi-mart', currency: 'INR', taxMode: 'INCLUSIVE', timezone: 'Asia/Kolkata', status: 'ACTIVE' },
          memberships: [{ id: 'm1', organisationId: orgId, storeId: null, role: 'OWNER', status: 'ACTIVE' }],
        }),
      });
    }
    if (path === '/stores') {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ data: [{ id: storeId, organisationId: orgId, code: 'MAIN', name: 'Main Bazaar', address: null, timezone: 'Asia/Kolkata', allowNegativeStock: false, active: true }] }),
      });
    }
    if (path === '/reports/sales') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ storeId, totalRevenueMinor: 0, totalDiscountMinor: 0, totalTaxMinor: 0, saleCount: 0, voidCount: 0, creditIssuedMinor: 0, daily: [], byPaymentMethod: [] }) });
    }
    if (path === '/reports/movers') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ fastMovers: [], slowMovers: [], data: [] }) });
    }
    if (path === '/sync/changes') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ products: [], stockBalances: [], customers: [], unitConversions: [], page: { nextCursor: null, hasMore: false }, serverTime: new Date().toISOString() }) });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [], page: { nextCursor: null, hasMore: false } }) });
  });
}

async function assertZeroCriticalOrSeriousA11y(page: Page, routePath: string) {
  await page.goto(routePath);
  await page.waitForLoadState('domcontentloaded');
  await expect(page.locator('h1, h2').first()).toBeVisible();
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  const bad = results.violations.filter((v) => v.impact === 'critical' || v.impact === 'serious');
  expect(
    bad,
    `WCAG violations on ${routePath}: ${JSON.stringify(bad.map((b) => ({ id: b.id, impact: b.impact, nodes: b.nodes.length })))}`,
  ).toEqual([]);
}

test.describe('KiranaOS WCAG 2.1 AA Accessibility Suite', () => {
  test('public landing and login pass axe with zero critical or serious violations', async ({ page }) => {
    await page.route('**/api/v1/auth/refresh', (route) =>
      route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":{"code":"UNAUTHORIZED"}}' }),
    );
    await assertZeroCriticalOrSeriousA11y(page, '/');
    await assertZeroCriticalOrSeriousA11y(page, '/login');
  });

  test('authenticated POS, inventory, credit, and reports pass axe with zero critical or serious violations', async ({ page }) => {
    await setupMockSession(page);
    for (const r of ['/pos', '/inventory', '/credit', '/reports']) {
      await assertZeroCriticalOrSeriousA11y(page, r);
    }
  });
});
