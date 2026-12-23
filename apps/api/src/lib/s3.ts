import crypto from 'node:crypto';
import { type Env } from '@kiranaos/config';
import { ERROR_CODES } from '@kiranaos/contracts';
import { AppError } from './errors.js';

function sha256Hex(data: Buffer | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function getSigningKey(secretKey: string, dateStamp: string, region: string, service = 's3'): Buffer {
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

function formatAmzDates(date = new Date()): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function buildObjectUrlParts(env: Env, objectKey: string) {
  if (!objectKey || objectKey.includes('\\') || objectKey.includes('\0')) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid object key.');
  }
  const cleanKey = objectKey.replace(/^\/+/, '');
  const segments = cleanKey.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid object key path traversal.');
  }
  const base = new URL(env.MINIO_ENDPOINT);
  const basePath = base.pathname.replace(/\/+$/, '');
  const encodedPath = `${basePath}/${encodeRfc3986(env.MINIO_BUCKET)}/${segments
    .map(encodeRfc3986)
    .join('/')}`;
  const origin = `${base.protocol}//${base.host}`;
  return {
    host: base.host,
    canonicalUri: encodedPath,
    url: `${origin}${encodedPath}`,
  };
}

export function createPresignedS3Url(
  env: Env,
  params: {
    method: 'GET' | 'PUT';
    objectKey: string;
    expiresInSec?: number;
    responseContentDisposition?: string;
    responseContentType?: string;
  },
): string {
  const expiresInSec = params.expiresInSec ?? 900;
  const { amzDate, dateStamp } = formatAmzDates();
  const { host, canonicalUri, url } = buildObjectUrlParts(env, params.objectKey);
  const credentialScope = `${dateStamp}/${env.MINIO_REGION}/s3/aws4_request`;

  const queryEntries: [string, string][] = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${env.MINIO_ACCESS_KEY}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresInSec)],
    ['X-Amz-SignedHeaders', 'host'],
  ];
  if (params.method === 'GET') {
    if (params.responseContentDisposition) {
      queryEntries.push(['response-content-disposition', params.responseContentDisposition]);
    }
    if (params.responseContentType) {
      queryEntries.push(['response-content-type', params.responseContentType]);
    }
  }
  queryEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalQuery = queryEntries
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join('&');

  const canonicalRequest = [
    params.method,
    canonicalUri,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(env.MINIO_SECRET_KEY, dateStamp, env.MINIO_REGION);
  const signature = hmacSha256(signingKey, stringToSign).toString('hex');

  return `${url}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

async function signedS3Fetch(
  env: Env,
  params: {
    method: 'GET' | 'PUT' | 'HEAD' | 'DELETE';
    objectKey: string;
    body?: Buffer;
    contentType?: string;
  },
): Promise<Response> {
  const { amzDate, dateStamp } = formatAmzDates();
  const { host, canonicalUri, url } = buildObjectUrlParts(env, params.objectKey);
  const payloadHash = sha256Hex(params.body ?? Buffer.alloc(0));
  const credentialScope = `${dateStamp}/${env.MINIO_REGION}/s3/aws4_request`;

  const headersList: [string, string][] = [
    ['host', host],
    ['x-amz-content-sha256', payloadHash],
    ['x-amz-date', amzDate],
  ];
  if (params.contentType) {
    headersList.push(['content-type', params.contentType]);
  }
  headersList.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalHeaders = headersList.map(([k, v]) => `${k}:${v}\n`).join('');
  const signedHeaders = headersList.map(([k]) => k).join(';');

  const canonicalRequest = [
    params.method,
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const signingKey = getSigningKey(env.MINIO_SECRET_KEY, dateStamp, env.MINIO_REGION);
  const signature = hmacSha256(signingKey, stringToSign).toString('hex');
  const authHeader = `AWS4-HMAC-SHA256 Credential=${env.MINIO_ACCESS_KEY}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const fetchHeaders: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    Authorization: authHeader,
  };
  if (params.contentType) {
    fetchHeaders['content-type'] = params.contentType;
  }

  try {
    return await fetch(url, {
      method: params.method,
      headers: fetchHeaders,
      body: params.body ? new Uint8Array(params.body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
  } catch (err) {
    throw new AppError(
      503,
      ERROR_CODES.DEPENDENCY_UNAVAILABLE,
      'Object storage service is unavailable.',
      { reason: err instanceof Error ? err.message : 'Network error' },
    );
  }
}

export async function putObjectToMinio(
  env: Env,
  params: { objectKey: string; body: Buffer; contentType: string },
): Promise<void> {
  const res = await signedS3Fetch(env, {
    method: 'PUT',
    objectKey: params.objectKey,
    body: params.body,
    contentType: params.contentType,
  });

  if (!res.ok) {
    throw new AppError(
      503,
      ERROR_CODES.DEPENDENCY_UNAVAILABLE,
      `Failed to store file in object storage (HTTP ${res.status}).`,
    );
  }
}

export async function headObjectInMinio(
  env: Env,
  objectKey: string,
): Promise<{ exists: boolean; contentLength?: number }> {
  const res = await signedS3Fetch(env, {
    method: 'HEAD',
    objectKey,
  });
  if (res.status === 404) return { exists: false };
  if (!res.ok) {
    throw new AppError(
      503,
      ERROR_CODES.DEPENDENCY_UNAVAILABLE,
      `Object storage HEAD failed (HTTP ${res.status}).`,
    );
  }
  const len = res.headers.get('content-length');
  return { exists: true, contentLength: len ? Number(len) : undefined };
}

export async function getObjectFromMinio(
  env: Env,
  objectKey: string,
  maxBytes = env.MAX_UPLOAD_BYTES,
): Promise<Buffer> {
  const res = await signedS3Fetch(env, {
    method: 'GET',
    objectKey,
  });
  if (res.status === 404) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Uploaded object not found in storage.');
  }
  if (!res.ok) {
    throw new AppError(
      503,
      ERROR_CODES.DEPENDENCY_UNAVAILABLE,
      `Object storage GET failed (HTTP ${res.status}).`,
    );
  }
  const lenHeader = res.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    throw new AppError(413, ERROR_CODES.FILE_TOO_LARGE, 'Uploaded file exceeds size limit.');
  }
  const arr = await res.arrayBuffer();
  const buf = Buffer.from(arr);
  if (buf.length > maxBytes) {
    throw new AppError(413, ERROR_CODES.FILE_TOO_LARGE, 'Uploaded file exceeds size limit.');
  }
  return buf;
}

export async function deleteObjectFromMinio(env: Env, objectKey: string): Promise<void> {
  const res = await signedS3Fetch(env, {
    method: 'DELETE',
    objectKey,
  });
  if (!res.ok && res.status !== 404) {
    throw new AppError(
      503,
      ERROR_CODES.DEPENDENCY_UNAVAILABLE,
      `Failed to delete object from storage (HTTP ${res.status}).`,
    );
  }
}

export function detectAllowedInvoiceMime(buf: Buffer, declaredMime?: string): string | null {
  if (buf.length >= 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) {
    return 'application/pdf';
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  void declaredMime;
  return null;
}
