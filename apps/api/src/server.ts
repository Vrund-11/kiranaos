import { loadDotEnvFile, loadEnv } from '@kiranaos/config';
import { buildApp } from './app.js';
import { registerCoreModules } from './core-modules.js';

loadDotEnvFile();
const env = loadEnv();
const { app } = await buildApp({ env, registerCoreModules });

const shutdown = async (signal: string) => {
  app.log.info({ signal }, 'Received shutdown signal; closing Fastify server');
  await app.close();
  process.exit(0);
};

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

await app.listen({ port: env.API_PORT, host: '0.0.0.0' });
