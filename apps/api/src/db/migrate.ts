import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnvFile, loadEnv } from '@kiranaos/config';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDbClient } from './client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultMigrationsFolder = path.resolve(__dirname, '../../drizzle');

export async function runMigrations(
  connectionString?: string,
  migrationsFolder = defaultMigrationsFolder,
): Promise<void> {
  loadDotEnvFile();
  const env = loadEnv();
  const dsn = connectionString ?? env.DATABASE_MIGRATE_URL ?? env.DATABASE_URL;
  const { pool, db } = createDbClient(dsn, 2);

  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm;');
    await pool.query('CREATE EXTENSION IF NOT EXISTS citext;');
    await migrate(db, { migrationsFolder });
  } finally {
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('migrate.ts')) {
  await runMigrations();
  console.log('Migrations applied successfully.');
}
