import crypto from 'node:crypto';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { loadEnv, type Env } from '@kiranaos/config';
import { ERROR_CODES } from '@kiranaos/contracts';
import { sql } from 'drizzle-orm';
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import { ZodError } from 'zod';
import { createDbClient, type Database, type DbClient } from './db/client.js';
import { AppError, formatErrorEnvelope, zodErrorToAppError } from './lib/errors.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { registerAdminRoutes } from './modules/admin/routes.js';
import {
  registerOrganisationRoutes,
  registerStaffRoutes,
  registerStoreRoutes,
} from './modules/stores/routes.js';
import { getAllowedOrigins, registerAuthPlugin } from './plugins/auth.js';

export const PINO_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.passwordHash',
  '*.accessToken',
  '*.refreshToken',
  '*.inviteToken',
  '*.secret',
  '*.token',
  '*.email',
  '*.phone',
  '*.address',
  '*.invoiceFileBytes',
  '*.MINIO_SECRET_KEY',
  '*.SMTP_PASS',
  '*.*.password',
  '*.*.passwordHash',
  '*.*.secret',
  '*.*.token',
  '*.*.inviteToken',
  '*.*.email',
  '*.*.phone',
  '*.*.address',
  'err.config.headers.authorization',
  'err.request.headers.authorization',
  'err.response.headers["set-cookie"]',
  'err.cause.password',
  'err.cause.token',
];

export interface CoreModuleDeps {
  db: Database;
  env: Env;
  redis: Redis | null;
}

export interface BuildAppOptions {
  env?: Env;
  dbClient?: DbClient;
  redis?: Redis | null;
  logger?: boolean | Record<string, unknown>;
  registerCoreModules?: (app: FastifyInstance, deps: CoreModuleDeps) => Promise<void> | void;
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === '23505'
  );
}

export async function buildApp(options: BuildAppOptions = {}): Promise<{
  app: FastifyInstance;
  env: Env;
  dbClient: DbClient;
  redis: Redis | null;
}> {
  const env = options.env ?? loadEnv();
  const dbClient = options.dbClient ?? createDbClient(env.DATABASE_URL);
  const ownsDb = !options.dbClient;

  let redis: Redis | null = null;
  let ownsRedis = false;
  if (options.redis !== undefined) {
    redis = options.redis;
  } else {
    redis = new Redis(env.REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      connectTimeout: 1500,
    });
    redis.on('error', () => {
      // Handled gracefully in /ready and fallback rate limiter
    });
    ownsRedis = true;
  }

  const loggerOption =
    options.logger === false
      ? false
      : {
          level: env.LOG_LEVEL,
          redact: { paths: PINO_REDACT_PATHS, censor: '[Redacted]' },
          ...(typeof options.logger === 'object' ? options.logger : {}),
        };

  const app = Fastify({
    logger: loggerOption,
    trustProxy: env.TRUST_PROXY,
    genReqId(req) {
      const headerVal = req.headers['x-request-id'];
      if (typeof headerVal === 'string' && headerVal.trim().length > 0 && headerVal.length <= 128) {
        return headerVal.trim();
      }
      return crypto.randomUUID();
    },
  });

  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('X-Request-Id', request.id);
    return payload;
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
      },
    },
  });

  await app.register(cors, {
    origin: getAllowedOrigins(env),
    credentials: true,
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
  });

  await app.register(cookie);

  await app.register(multipart, {
    limits: {
      fileSize: env.MAX_UPLOAD_BYTES,
      files: 1,
    },
  });

  if (redis && redis.status === 'wait') {
    await redis.connect().catch(() => undefined);
  }

  if (env.RATE_LIMIT_ENABLED) {
    await app.register(rateLimit, {
      global: true,
      max: 300,
      timeWindow: '1 minute',
      ...(redis && redis.status === 'ready' ? { redis } : {}),
    });
  }

  if (env.NODE_ENV !== 'production') {
    await app.register(swagger, {
      openapi: {
        openapi: '3.1.0',
        info: {
          title: 'KiranaOS API',
          version: '0.1.0',
          description: 'Reliability-first retail inventory, POS, credit, and offline sync API.',
        },
        components: {
          securitySchemes: {
            bearerAuth: {
              type: 'http',
              scheme: 'bearer',
              bearerFormat: 'JWT',
            },
          },
        },
      },
    });

    await app.register(swaggerUi, {
      routePrefix: '/docs',
    });
  }

  registerAuthPlugin(app);

  app.setErrorHandler((err, request, reply) => {
    const requestId = request.id;

    if (err instanceof AppError) {
      return reply
        .status(err.statusCode)
        .send(formatErrorEnvelope(err.code, err.message, requestId, err.details));
    }

    if (err instanceof ZodError) {
      const mapped = zodErrorToAppError(err);
      return reply
        .status(mapped.statusCode)
        .send(formatErrorEnvelope(mapped.code, mapped.message, requestId, mapped.details));
    }

    const fastifyErr = err as FastifyError;
    if (fastifyErr.code === 'FST_REQ_FILE_TOO_LARGE') {
      return reply
        .status(413)
        .send(
          formatErrorEnvelope(
            ERROR_CODES.FILE_TOO_LARGE,
            'Uploaded file exceeds maximum allowed size.',
            requestId,
          ),
        );
    }

    if (fastifyErr.statusCode === 429) {
      return reply
        .status(429)
        .send(formatErrorEnvelope(ERROR_CODES.RATE_LIMITED, 'Too many requests.', requestId));
    }

    if (fastifyErr.validation) {
      return reply
        .status(400)
        .send(
          formatErrorEnvelope(ERROR_CODES.VALIDATION_ERROR, fastifyErr.message, requestId),
        );
    }

    if (isPgUniqueViolation(err)) {
      return reply
        .status(409)
        .send(formatErrorEnvelope(ERROR_CODES.DUPLICATE_KEY, 'Resource already exists.', requestId));
    }

    request.log.error({ err, requestId }, 'Unhandled request error');
    return reply
      .status(500)
      .send(formatErrorEnvelope(ERROR_CODES.INTERNAL_ERROR, 'Internal server error.', requestId));
  });

  const healthHandler = async () => ({ status: 'ok' });

  const readyHandler = async (_request: unknown, reply: { status: (code: number) => { send: (body: unknown) => unknown } }) => {
    let pgOk = false;
    try {
      await dbClient.db.execute(sql`SELECT 1`);
      pgOk = true;
    } catch {
      pgOk = false;
    }

    let redisStatus: 'ok' | 'degraded' = 'degraded';
    if (redis) {
      try {
        if (redis.status === 'wait') {
          await redis.connect();
        }
        const pong = await redis.ping();
        if (pong === 'PONG') redisStatus = 'ok';
      } catch {
        redisStatus = 'degraded';
      }
    }

    if (!pgOk) {
      return reply.status(503).send({
        status: 'unavailable',
        postgres: 'down',
        redis: redisStatus,
      });
    }

    return reply.status(200).send({
      status: redisStatus === 'ok' ? 'ok' : 'degraded',
      postgres: 'ok',
      redis: redisStatus,
    });
  };

  app.get('/health', healthHandler);
  app.get('/api/v1/health', healthHandler);
  app.get('/ready', readyHandler);
  app.get('/api/v1/ready', readyHandler);

  await app.register(
    async (v1) => {
      await v1.register(
        async (authApp) => {
          await registerAuthRoutes(authApp, { db: dbClient.db, env });
        },
        { prefix: '/auth' },
      );

      await v1.register(
        async (storeApp) => {
          await registerStoreRoutes(storeApp, { db: dbClient.db, env });
        },
        { prefix: '/stores' },
      );

      await v1.register(
        async (staffApp) => {
          await registerStaffRoutes(staffApp, { db: dbClient.db, env });
        },
        { prefix: '/staff' },
      );

      await v1.register(
        async (orgApp) => {
          await registerOrganisationRoutes(orgApp, { db: dbClient.db, env });
        },
        { prefix: '/organisation' },
      );

      await v1.register(
        async (adminApp) => {
          await registerAdminRoutes(adminApp, { db: dbClient.db, env });
        },
        { prefix: '/admin' },
      );

      if (options.registerCoreModules) {
        await options.registerCoreModules(v1, { db: dbClient.db, env, redis });
      }
    },
    { prefix: '/api/v1' },
  );

  app.addHook('onClose', async () => {
    if (ownsRedis && redis && redis.status !== 'end') {
      await redis.quit().catch(() => redis.disconnect());
    }
    if (ownsDb) {
      await dbClient.pool.end();
    }
  });

  return { app, env, dbClient, redis };
}
