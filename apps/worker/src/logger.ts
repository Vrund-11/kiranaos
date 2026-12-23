import pino, { type Logger } from 'pino';

export const PINO_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.passwordHash',
  '*.accessToken',
  '*.refreshToken',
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
