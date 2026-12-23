import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDotEnvFile, loadEnv } from './index.js';

describe('@kiranaos/config', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads defaults in development/test and merges overrides over process.env', () => {
    const env = loadEnv({
      NODE_ENV: 'test',
      API_PORT: '4100',
      OCR_ENABLED: 'true',
      RATE_LIMIT_ENABLED: 'false',
    });

    expect(env.NODE_ENV).toBe('test');
    expect(env.API_PORT).toBe(4100);
    expect(env.OCR_ENABLED).toBe(true);
    expect(env.RATE_LIMIT_ENABLED).toBe(false);
    expect(env.MINIO_BUCKET).toBe('kiranaos-invoices');
    expect(env.ACCESS_TOKEN_TTL_SEC).toBe(900);
  });

  it('rejects dev/weak secrets, dev DB credentials, and wildcard CORS in production', () => {
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        JWT_ACCESS_SECRET: 'dev_only_replace_me_with_32plus_random_bytes_access',
        JWT_REFRESH_PEPPER: 'prod_strong_pepper_32plus_characters_unique_value_1234',
        DATABASE_URL: 'postgresql://prod:prodpass@db:5432/kiranaos',
        MINIO_ACCESS_KEY: 'prodminio',
        MINIO_SECRET_KEY: 'prodminiosecret123',
      }),
    ).toThrow(/JWT_ACCESS_SECRET/);

    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        JWT_ACCESS_SECRET: 'prod_strong_access_32plus_characters_unique_value_1234',
        JWT_REFRESH_PEPPER: 'prod_strong_pepper_32plus_characters_unique_value_1234',
        DATABASE_URL: 'postgresql://kirana:kirana_dev@db:5432/kiranaos',
        MINIO_ACCESS_KEY: 'prodminio',
        MINIO_SECRET_KEY: 'prodminiosecret123',
      }),
    ).toThrow(/DATABASE_URL/);

    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        JWT_ACCESS_SECRET: 'prod_strong_access_32plus_characters_unique_value_1234',
        JWT_REFRESH_PEPPER: 'prod_strong_pepper_32plus_characters_unique_value_1234',
        DATABASE_URL: 'postgresql://prod:prodpass@db:5432/kiranaos',
        MINIO_ACCESS_KEY: 'minioadmin',
        MINIO_SECRET_KEY: 'minioadmin',
      }),
    ).toThrow(/MINIO_SECRET_KEY/);

    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        JWT_ACCESS_SECRET: 'prod_strong_access_32plus_characters_unique_value_1234',
        JWT_REFRESH_PEPPER: 'prod_strong_pepper_32plus_characters_unique_value_1234',
        DATABASE_URL: 'postgresql://prod:prodpass@db:5432/kiranaos',
        MINIO_ACCESS_KEY: 'prodminio',
        MINIO_SECRET_KEY: 'prodminiosecret123',
        WEB_ORIGIN: '*',
      }),
    ).toThrow(/WEB_ORIGIN/);
  });

  it('accepts valid production configuration and rejects insecure non-localhost TLS', () => {
    const env = loadEnv({
      NODE_ENV: 'production',
      JWT_ACCESS_SECRET: 'prod_strong_access_32plus_characters_unique_value_1234',
      JWT_REFRESH_PEPPER: 'prod_strong_pepper_32plus_characters_unique_value_1234',
      DATABASE_URL: 'postgresql://prod:strong_pass@db.internal:5432/kiranaos?sslmode=require',
      REDIS_URL: 'rediss://:redispass@redis.internal:6379',
      MINIO_ENDPOINT: 'https://s3.internal:9000',
      MINIO_ACCESS_KEY: 'prodminio',
      MINIO_SECRET_KEY: 'prodminiosecret123',
      SMTP_HOST: 'smtp.internal',
      SMTP_PORT: '465',
      SMTP_SECURE: 'true',
      WEB_ORIGIN: 'https://app.kiranaos.in',
    });

    expect(env.NODE_ENV).toBe('production');
    expect(env.WEB_ORIGIN).toBe('https://app.kiranaos.in');
    expect(env.SMTP_SECURE).toBe(true);

    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        JWT_ACCESS_SECRET: 'prod_strong_access_32plus_characters_unique_value_1234',
        JWT_REFRESH_PEPPER: 'prod_strong_pepper_32plus_characters_unique_value_1234',
        DATABASE_URL: 'postgresql://prod:strong_pass@db.internal:5432/kiranaos',
        MINIO_ACCESS_KEY: 'prodminio',
        MINIO_SECRET_KEY: 'prodminiosecret123',
        WEB_ORIGIN: 'https://app.kiranaos.in',
      }),
    ).toThrow(/DATABASE_URL/);
  });

  it('loads variables from .env file without clobbering existing process.env', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirana-cfg-'));
    tempDirs.push(tmpDir);
    const subDir = path.join(tmpDir, 'apps', 'api');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.env'),
      [
        '# comment',
        'KIRANA_TEST_DOTENV_A=hello',
        'export KIRANA_TEST_DOTENV_B="world"',
      ].join('\n'),
      'utf8',
    );

    process.env.KIRANA_TEST_DOTENV_A = 'already_set';
    delete process.env.KIRANA_TEST_DOTENV_B;

    const loaded = loadDotEnvFile({ cwd: subDir });
    expect(loaded).toBe(path.join(tmpDir, '.env'));
    expect(process.env.KIRANA_TEST_DOTENV_A).toBe('already_set');
    expect(process.env.KIRANA_TEST_DOTENV_B).toBe('world');

    delete process.env.KIRANA_TEST_DOTENV_A;
    delete process.env.KIRANA_TEST_DOTENV_B;
  });
});
