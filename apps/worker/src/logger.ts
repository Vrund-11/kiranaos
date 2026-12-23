import pino, { type Logger } from 'pino';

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
  '*.apiKey',
  '*.authorization',
  '*.cookie',
  '*.email',
  '*.phone',
  '*.address',
  '*.invoiceFileBytes',
  '*.DATABASE_URL',
  '*.REDIS_URL',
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
  'dlqErr.config.headers.authorization',
  'dlqErr.cause.password',
];

export function createWorkerLogger(level = 'info'): Logger {
  return pino({
    level,
    base: { service: 'kiranaos-worker' },
    redact: {
      paths: PINO_REDACT_PATHS,
      censor: '[Redacted]',
    },
  });
}
