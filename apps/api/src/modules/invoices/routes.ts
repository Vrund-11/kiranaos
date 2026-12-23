import crypto from 'node:crypto';
import { type Env } from '@kiranaos/config';
import { ERROR_CODES, OUTBOX_EVENT_TYPES, UuidSchema } from '@kiranaos/contracts';
import { and, eq } from 'drizzle-orm';
import { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { type Database } from '../../db/client.js';
import { outboxEvents, uploadedFiles } from '../../db/schema/index.js';
import { AppError } from '../../lib/errors.js';
import {
  extractIdempotencyKey,
  runWithIdempotencyTx,
  sendIdempotentReply,
} from '../../lib/idempotency.js';
import {
  createPresignedS3Url,
  deleteObjectFromMinio,
  detectAllowedInvoiceMime,
  getObjectFromMinio,
  headObjectInMinio,
  putObjectToMinio,
} from '../../lib/s3.js';
import { createAuthHelpers, requireStoreAccess } from '../../plugins/auth.js';

const PresignInvoiceSchema = z.object({
  storeId: UuidSchema,
  filename: z.string().trim().min(1).max(160),
  mimeType: z.enum(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']),
  sizeBytes: z.number().int().positive().max(10_485_760),
});

const CompleteInvoiceUploadSchema = z.object({
  storeId: UuidSchema,
  objectKey: z.string().trim().min(5).max(255),
  mimeType: z.enum(['application/pdf', 'image/png', 'image/jpeg', 'image/webp']),
  sizeBytes: z.number().int().positive().max(10_485_760),
  sha256: z.string().regex(/^[a-f0-9]{64}$/i),
});

const ALLOWED_EXT_BY_MIME: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'text/csv': 'csv',
  'text/csv; charset=utf-8': 'csv',
};

function buildDownloadUrl(env: Env, objectKey: string, mimeType: string): string {
  const ext = ALLOWED_EXT_BY_MIME[mimeType] ?? 'bin';
  return createPresignedS3Url(env, {
    method: 'GET',
    objectKey,
    expiresInSec: 300,
    responseContentDisposition: `attachment; filename="invoice.${ext}"`,
    responseContentType: mimeType,
  });
}

export async function registerInvoiceRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: Env },
): Promise<void> {
  const { db, env } = deps;
  const { authenticate, requireRole } = createAuthHelpers(db, env);

  app.post(
    '/files/invoices',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: false });

      if (!request.isMultipart()) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Expected multipart/form-data upload.');
      }

      let storeIdRaw: string | undefined;
      let buf: Buffer | null = null;
      let declaredMime: string | undefined;

      for await (const part of request.parts()) {
        if (part.type === 'field' && part.fieldname === 'storeId') {
          storeIdRaw = String(part.value);
        } else if (part.type === 'file') {
          const fileBuf = await part.toBuffer();
          if (part.file.truncated || fileBuf.length > env.MAX_UPLOAD_BYTES) {
            throw new AppError(413, ERROR_CODES.FILE_TOO_LARGE, 'File exceeds maximum upload size.');
          }
          buf = fileBuf;
          declaredMime = part.mimetype;
        }
      }

      if (!buf) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Missing file field in upload.');
      }

      const storeIdParsed = UuidSchema.safeParse(storeIdRaw);
      if (!storeIdParsed.success) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Valid storeId field is required.');
      }
      const storeId = storeIdParsed.data;
      await requireStoreAccess(db, request.auth!, storeId, [
        'OWNER',
        'MANAGER',
        'INVENTORY_CLERK',
      ]);

      if (buf.length === 0) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Uploaded file is empty.');
      }
      if (buf.length > env.MAX_UPLOAD_BYTES) {
        throw new AppError(413, ERROR_CODES.FILE_TOO_LARGE, 'File exceeds maximum upload size.');
      }

      const detectedMime = detectAllowedInvoiceMime(buf, declaredMime);
      if (!detectedMime) {
        throw new AppError(
          415,
          ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
          'Unsupported file type. Allowed: PDF, PNG, JPEG, WEBP.',
        );
      }

      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const ext = ALLOWED_EXT_BY_MIME[detectedMime] ?? 'bin';
      const objectKey = `invoices/${orgId}/${storeId}/${crypto.randomUUID()}.${ext}`;

      await putObjectToMinio(env, {
        objectKey,
        body: buf,
        contentType: detectedMime,
      });

      let outcome;
      try {
        outcome = await db.transaction(async (tx) => {
          await requireStoreAccess(tx, request.auth!, storeId, [
            'OWNER',
            'MANAGER',
            'INVENTORY_CLERK',
          ]);
          return runWithIdempotencyTx(
            tx,
            {
              organisationId: orgId,
              storeId,
              actorId: request.auth!.userId,
              routeKey: 'POST /api/v1/files/invoices',
              idemKey,
              payload: { storeId, sha256, sizeBytes: buf.length, mimeType: detectedMime },
              statusCode: 201,
            },
            async () => {
              const ocrStatus = env.OCR_ENABLED ? 'PENDING' : 'SKIPPED';
              const [created] = await tx
                .insert(uploadedFiles)
                .values({
                  organisationId: orgId,
                  storeId,
                  uploadedBy: request.auth!.userId,
                  purpose: 'PURCHASE_INVOICE',
                  objectKey,
                  mimeType: detectedMime,
                  sizeBytes: buf.length,
                  sha256,
                  ocrStatus,
                })
                .returning();

              if (env.OCR_ENABLED) {
                await tx.insert(outboxEvents).values({
                  organisationId: orgId,
                  storeId,
                  eventType: OUTBOX_EVENT_TYPES.INVOICE_OCR_REQUESTED,
                  aggregateType: 'UPLOADED_FILE',
                  aggregateId: created!.id,
                  payloadJson: {
                    fileId: created!.id,
                    uploadedFileId: created!.id,
                    objectKey,
                    mimeType: detectedMime,
                  },
                });
              }

              return {
                ...created!,
                downloadUrl: buildDownloadUrl(env, created!.objectKey, created!.mimeType),
              };
            },
          );
        });
      } catch (err) {
        await deleteObjectFromMinio(env, objectKey).catch(() => undefined);
        throw err;
      }

      if (outcome.replay) {
        await deleteObjectFromMinio(env, objectKey).catch(() => undefined);
      }

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.post(
    '/files/invoices/presign',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const body = PresignInvoiceSchema.parse(request.body);
      await requireStoreAccess(db, request.auth!, body.storeId, [
        'OWNER',
        'MANAGER',
        'INVENTORY_CLERK',
      ]);

      const ext = ALLOWED_EXT_BY_MIME[body.mimeType] ?? 'bin';
      const objectKey = `invoices/${orgId}/${body.storeId}/${crypto.randomUUID()}.${ext}`;
      const expiresInSec = 900;
      const uploadUrl = createPresignedS3Url(env, {
        method: 'PUT',
        objectKey,
        expiresInSec,
      });

      return reply.status(200).send({
        objectKey,
        uploadUrl,
        expiresInSec,
      });
    },
  );

  app.post(
    '/files/invoices/complete',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const idemKey = extractIdempotencyKey(request, { required: false });
      const body = CompleteInvoiceUploadSchema.parse(request.body);
      await requireStoreAccess(db, request.auth!, body.storeId, [
        'OWNER',
        'MANAGER',
        'INVENTORY_CLERK',
      ]);

      const ext = ALLOWED_EXT_BY_MIME[body.mimeType] ?? 'bin';
      const expectedKeyRegex = new RegExp(
        `^invoices/${orgId}/${body.storeId}/[0-9a-f-]{36}\\.${ext}$`,
      );
      if (!expectedKeyRegex.test(body.objectKey)) {
        throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Object key does not match allowed invoice format.');
      }

      const head = await headObjectInMinio(env, body.objectKey);
      if (!head.exists) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Uploaded object not found in storage.');
      }
      if (head.contentLength !== undefined && head.contentLength <= 0) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Uploaded file is empty.');
      }
      if (head.contentLength !== undefined && head.contentLength > env.MAX_UPLOAD_BYTES) {
        throw new AppError(413, ERROR_CODES.FILE_TOO_LARGE, 'Uploaded file exceeds size limit.');
      }

      const objBuf = await getObjectFromMinio(env, body.objectKey, env.MAX_UPLOAD_BYTES);
      if (objBuf.length === 0) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Uploaded file is empty.');
      }
      if (objBuf.length > env.MAX_UPLOAD_BYTES) {
        throw new AppError(413, ERROR_CODES.FILE_TOO_LARGE, 'Uploaded file exceeds size limit.');
      }
      const detectedMime = detectAllowedInvoiceMime(objBuf, body.mimeType);
      if (!detectedMime || detectedMime !== body.mimeType) {
        throw new AppError(
          415,
          ERROR_CODES.UNSUPPORTED_MEDIA_TYPE,
          'Uploaded object magic bytes do not match declared mimeType.',
        );
      }
      const actualSha256 = crypto.createHash('sha256').update(objBuf).digest('hex');
      if (actualSha256 !== body.sha256.toLowerCase()) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'Uploaded object SHA-256 checksum mismatch.',
        );
      }

      const outcome = await db.transaction(async (tx) => {
        await requireStoreAccess(tx, request.auth!, body.storeId, [
          'OWNER',
          'MANAGER',
          'INVENTORY_CLERK',
        ]);
        return runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            storeId: body.storeId,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/files/invoices/complete',
            idemKey,
            payload: body,
            statusCode: 201,
          },
          async () => {
            const ocrStatus = env.OCR_ENABLED ? 'PENDING' : 'SKIPPED';
            const [created] = await tx
              .insert(uploadedFiles)
              .values({
                organisationId: orgId,
                storeId: body.storeId,
                uploadedBy: request.auth!.userId,
                purpose: 'PURCHASE_INVOICE',
                objectKey: body.objectKey,
                mimeType: detectedMime,
                sizeBytes: objBuf.length,
                sha256: actualSha256,
                ocrStatus,
              })
              .returning();

            if (env.OCR_ENABLED) {
              await tx.insert(outboxEvents).values({
                organisationId: orgId,
                storeId: body.storeId,
                eventType: OUTBOX_EVENT_TYPES.INVOICE_OCR_REQUESTED,
                aggregateType: 'UPLOADED_FILE',
                aggregateId: created!.id,
                payloadJson: {
                  fileId: created!.id,
                  uploadedFileId: created!.id,
                  objectKey: created!.objectKey,
                  mimeType: created!.mimeType,
                },
              });
            }

            return {
              ...created!,
              downloadUrl: buildDownloadUrl(env, created!.objectKey, created!.mimeType),
            };
          },
        );
      });

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.get(
    '/files/:fileId',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK', 'ACCOUNTANT'])] },
    async (request, reply) => {
      const orgId = request.auth!.orgId!;
      const { fileId } = z.object({ fileId: UuidSchema }).parse(request.params);

      const [file] = await db
        .select()
        .from(uploadedFiles)
        .where(and(eq(uploadedFiles.organisationId, orgId), eq(uploadedFiles.id, fileId)))
        .limit(1);

      if (!file) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'File not found.');
      }

      const allowedRoles =
        file.purpose === 'REPORT_EXPORT'
          ? (['OWNER', 'MANAGER', 'ACCOUNTANT'] as const)
          : (['OWNER', 'MANAGER', 'INVENTORY_CLERK'] as const);
      await requireStoreAccess(db, request.auth!, file.storeId, allowedRoles);

      const downloadUrl = buildDownloadUrl(env, file.objectKey, file.mimeType);

      return reply.status(200).send({
        ...file,
        downloadUrl,
      });
    },
  );
}
