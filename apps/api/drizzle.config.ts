import { defineConfig } from 'drizzle-kit';
import { loadDotEnvFile, loadEnv } from '@kiranaos/config';

loadDotEnvFile();
const env = loadEnv();

export default defineConfig({
  schema: './src/db/schema/index.ts',
  out: './drizzle',
  dialect: 'postgresql',
  dbCredentials: {
    url: env.DATABASE_MIGRATE_URL ?? env.DATABASE_URL,
  },
});
