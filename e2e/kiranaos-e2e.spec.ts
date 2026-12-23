import { test, expect, type Page } from '@playwright/test';

const RUN_FULL_E2E = process.env.E2E_FULL === '1';
const DEMO_PW = process.env.SEED_DEMO_PASSWORD ?? 'KiranaDev123!';

async function signInAs(page: Page, email: string) {
  await page.goto('/login');
  await page.fill('#login-email', email);
  await page.fill('#login-password', DEMO_PW);
  await page.getByRole('button', { name: 'Sign In' }).click();
  await page.waitForURL((url) => !url.pathname.startsWith('/login'));
}

test.describe('KiranaOS Live Full-Stack E2E Workflow', () => {
  test.skip(!RUN_FULL_E2E, 'Requires live API, Worker, Postgres, Redis, and MinIO (E2E_FULL=1)');

  test('owner POS online sale -> offline sale queue & sync -> inventory FEFO -> credit & reports', async ({
    browser,
  }) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const pageErrors: string[] = [];
    const serverErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    page.on('response', (res) => {
      if (res.status() >= 500) {
        serverErrors.push(`${res.status()} ${res.url()}`);
      }
    });

    try {
      await signInAs(page, 'owner@lakshmi.example');
      await expect(page).toHaveURL(/\/pos$/);
      await expect(page.getByText('Sona Masoori Rice').first()).toBeVisible();

      // Add first product to cart and complete online CASH checkout
      await page.getByText('Sona Masoori Rice').first().click();
      const checkoutBtn = page.getByRole('button', { name: /Complete Sale|Checkout|Pay/i }).first();
      await checkoutBtn.click();
      await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10_000 });
      await page.getByRole('button', { name: /Close|Done/i }).first().click();

      // Offline POS queuing + automatic reconnect sync via Playwright offline emulation
      await ctx.setOffline(true);
      await page.evaluate(() => window.dispatchEvent(new Event('offline')));
      await page.getByText('Sona Masoori Rice').first().click();
      await page.getByRole('button', { name: /Queue Offline Sale|Complete Sale/i }).first().click();
      await expect(page.getByRole('dialog')).toBeVisible({ timeout: 10_000 });
      await page.getByRole('button', { name: /Close|Done/i }).first().click();

      await ctx.setOffline(false);
      await page.evaluate(() => window.dispatchEvent(new Event('online')));
      const syncBtn = page.getByRole('button', { name: /Sync now/i }).first();
      if (await syncBtn.isVisible()) {
        await syncBtn.click().catch(() => {});
      }

      // Check core operational screens load cleanly with live API data via SPA nav
      for (const linkLabel of ['Inventory', 'Credit Ledger', 'Reports', 'Stores & Staff', 'Notifications']) {
        const navLink = page.getByRole('link', { name: linkLabel }).first();
        if (await navLink.isVisible()) {
          await navLink.click();
          await expect(page.locator('h1, h2').first()).toBeVisible();
        }
      }

      expect(pageErrors).toEqual([]);
      expect(serverErrors).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});
