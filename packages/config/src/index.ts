import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

const DEV_ACCESS_DEFAULT = 'dev_only_replace_me_with_32plus_random_bytes_access';
const DEV_PEPPER_DEFAULT = 'dev_only_replace_me_with_32plus_random_bytes_pepper';
const WEAK_SECRET_MARKERS = ['dev_only', 'replace_me', 'changeme', 'default_secret'];

function booleanFromString(defaultValue: boolean) {
  return z
    .union([z.boolean(), z.string()])
    .optional()
    .transform((val, ctx) => {
      if (val === undefined || val === '') return defaultValue;
      if (typeof val === 'boolean') return val;
      const normalized = val.trim().toLowerCase();
      if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
      if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Invalid boolean env value: ${val}`,
      });
      return z.NEVER;
    });
}

function isWeakSecret(value: string): boolean {
  const lower = value.toLowerCase();
  return WEAK_SECRET_MARKERS.some((marker) => lower.includes(marker));
}

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    API_PORT: z.coerce.number().int().min(1).max(65535).default(3001),
    WEB_ORIGIN: z.string().min(1).default('http://localhost:5173'),
    TRUST_PROXY: booleanFromString(false),

    DATABASE_URL: z
      .string()
      .min(1)
      .default('postgresql://kirana:kirana_dev@localhost:5432/kiranaos'),
    DATABASE_MIGRATE_URL: z.string().min(1).optional(),
    REDIS_URL: z.string().min(1).default('redis://localhost:6379'),

    JWT_ACCESS_SECRET: z.string().min(32).default(DEV_ACCESS_DEFAULT),
    JWT_REFRESH_PEPPER: z.string().min(32).default(DEV_PEPPER_DEFAULT),
    ACCESS_TOKEN_TTL_SEC: z.coerce.number().int().positive().default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(14),

    MINIO_ENDPOINT: z.string().url().default('http://localhost:9000'),
    MINIO_ACCESS_KEY: z.string().min(1).default('minioadmin'),
    MINIO_SECRET_KEY: z.string().min(1).default('minioadmin'),
    MINIO_BUCKET: z.string().min(1).default('kiranaos-invoices'),
    MINIO_REGION: z.string().min(1).default('us-east-1'),
    MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(10_485_760),

    SMTP_HOST: z.string().min(1).default('localhost'),
    SMTP_PORT: z.coerce.number().int().positive().default(1025),
    SMTP_SECURE: booleanFromString(false),
    SMTP_USER: z.string().min(1).optional(),
    SMTP_PASS: z.string().min(1).optional(),
    SMTP_FROM: z.string().email().default('noreply@kiranaos.local'),

    OCR_ENABLED: booleanFromString(false),
    OLLAMA_URL: z.string().url().default('http://localhost:11434'),
    OLLAMA_MODEL: z.string().min(1).default('llama3.2:3b'),

    DEFAULT_SYNC_BATCH_MAX: z.coerce.number().int().min(1).max(200).default(50),
    OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(100).default(1000),
    RATE_LIMIT_ENABLED: booleanFromString(true),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV !== 'production') return;

    if (data.JWT_ACCESS_SECRET === DEV_ACCESS_DEFAULT || isWeakSecret(data.JWT_ACCESS_SECRET)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_ACCESS_SECRET'],
        message: 'Production JWT_ACCESS_SECRET cannot use dev/default placeholder values',
      });
    }
    if (data.JWT_REFRESH_PEPPER === DEV_PEPPER_DEFAULT || isWeakSecret(data.JWT_REFRESH_PEPPER)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_REFRESH_PEPPER'],
        message: 'Production JWT_REFRESH_PEPPER cannot use dev/default placeholder values',
      });
    }
    if (data.JWT_ACCESS_SECRET === data.JWT_REFRESH_PEPPER) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['JWT_REFRESH_PEPPER'],
        message: 'JWT_REFRESH_PEPPER must differ from JWT_ACCESS_SECRET',
      });
    }
    if (
      data.DATABASE_URL.includes('kirana_dev') ||
      data.DATABASE_URL.includes('kirana_admin_dev')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_URL'],
        message: 'Production DATABASE_URL cannot use dev credentials',
      });
    }
    if (data.MINIO_ACCESS_KEY === 'minioadmin' || data.MINIO_SECRET_KEY === 'minioadmin') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MINIO_SECRET_KEY'],
        message: 'Production MinIO credentials cannot use default minioadmin',
      });
    }
    if (data.WEB_ORIGIN.trim() === '*') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['WEB_ORIGIN'],
        message: 'Production WEB_ORIGIN cannot be wildcard *',
      });
    }
    const isLocalHost = (host: string) =>
      host === 'localhost' || host === '127.0.0.1' || host === '::1';

    for (const origin of data.WEB_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)) {
      try {
        const u = new URL(origin);
        if (u.protocol !== 'https:' && !isLocalHost(u.hostname)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['WEB_ORIGIN'],
            message: 'Production WEB_ORIGIN must use https:// for non-localhost origins',
          });
        }
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['WEB_ORIGIN'],
          message: `Invalid WEB_ORIGIN URL: ${origin}`,
        });
      }
    }

    try {
      const dbUrl = new URL(data.DATABASE_URL);
      const sslMode = dbUrl.searchParams.get('sslmode');
      if (sslMode === 'disable') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['DATABASE_URL'],
          message: 'Production DATABASE_URL cannot disable TLS (sslmode=disable)',
        });
      } else if (!isLocalHost(dbUrl.hostname) && !['require', 'verify-ca', 'verify-full'].includes(sslMode ?? '')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['DATABASE_URL'],
          message: 'Production DATABASE_URL must require TLS (sslmode=require|verify-ca|verify-full)',
        });
      }
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['DATABASE_URL'],
        message: 'Invalid DATABASE_URL',
      });
    }

    try {
      const redisUrl = new URL(data.REDIS_URL);
      if (!isLocalHost(redisUrl.hostname) && redisUrl.protocol !== 'rediss:') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['REDIS_URL'],
          message: 'Production REDIS_URL must use rediss:// TLS for non-localhost hosts',
        });
      }
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['REDIS_URL'],
        message: 'Invalid REDIS_URL',
      });
    }

    const minioUrl = new URL(data.MINIO_ENDPOINT);
    if (!isLocalHost(minioUrl.hostname) && minioUrl.protocol !== 'https:') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['MINIO_ENDPOINT'],
        message: 'Production MINIO_ENDPOINT must use https:// for non-localhost hosts',
      });
    }

    if (!isLocalHost(data.SMTP_HOST) && !data.SMTP_SECURE && data.SMTP_PORT !== 465 && data.SMTP_PORT !== 587) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SMTP_SECURE'],
        message: 'Production SMTP must enable TLS (SMTP_SECURE=true or port 465/587)',
      });
    }
    if ((data.SMTP_USER && !data.SMTP_PASS) || (!data.SMTP_USER && data.SMTP_PASS)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['SMTP_PASS'],
        message: 'SMTP_USER and SMTP_PASS must both be provided together',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export interface LoadDotEnvOptions {
  cwd?: string;
  override?: boolean;
}

/**
 * Finds the nearest `.env` file walking upward from `cwd` and loads missing variables into `process.env`.
 */
export function loadDotEnvFile(options: LoadDotEnvOptions = {}): string | null {
  const startDir = path.resolve(options.cwd ?? process.cwd());
  let current = startDir;
  let envPath: string | null = null;

  for (let depth = 0; depth < 8; depth++) {
    const candidate = path.join(current, '.env');
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      envPath = candidate;
      break;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  if (!envPath) return null;

  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = stripped.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = stripped.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    let value = stripped.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }

    if (options.override || process.env[key] === undefined) {
      process.env[key] = value;
    }
  }

  return envPath;
}

export function loadEnv(overrides?: Record<string, string | undefined>): Env {
  const merged: Record<string, string | undefined> = {
    ...process.env,
    ...overrides,
  };
  return envSchema.parse(merged);
}
