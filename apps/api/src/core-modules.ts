import { type FastifyInstance } from 'fastify';
import { type CoreModuleDeps } from './app.js';
import { registerCatalogRoutes } from './modules/catalog/routes.js';
import { registerCreditRoutes } from './modules/credit/routes.js';
import { registerInventoryRoutes } from './modules/inventory/routes.js';
import { registerInvoiceRoutes } from './modules/invoices/routes.js';
import { registerPurchaseRoutes } from './modules/purchases/routes.js';
import { registerReportsRoutes } from './modules/reports/routes.js';
import { registerSalesRoutes } from './modules/sales/routes.js';
import { registerSyncRoutes } from './modules/sync/routes.js';

export async function registerCoreModules(
  app: FastifyInstance,
  deps: CoreModuleDeps,
): Promise<void> {
  const { db, env } = deps;
  await registerCatalogRoutes(app, { db, env });
  await registerPurchaseRoutes(app, { db, env });
  await registerInventoryRoutes(app, { db, env });
  await registerSalesRoutes(app, { db, env });
  await registerCreditRoutes(app, { db, env });
  await registerSyncRoutes(app, { db, env });
  await registerReportsRoutes(app, { db, env });
  await registerInvoiceRoutes(app, { db, env });
}
