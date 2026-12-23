import crypto from 'node:crypto';
import { type Env } from '@kiranaos/config';
import { ERROR_CODES, UuidSchema } from '@kiranaos/contracts';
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
  detectAllowedInvoiceMime,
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
};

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

      const filePart = await request.file();
      if (!filePart) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Missing file field in upload.');
      }

      const fields = filePart.fields as Record<string, { value?: string } | undefined>;
      const storeIdRaw = fields.storeId?.value;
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

      const buf = await filePart.toBuffer();
      if (buf.length === 0) {
        throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Uploaded file is empty.');
      }
      if (buf.length > env.MAX_UPLOAD_BYTES) {
        throw new AppError(413, ERROR_CODES.FILE_TOO_LARGE, 'File exceeds maximum upload size.');
      }

      const detectedMime = detectAllowedInvoiceMime(buf, filePart.mimetype);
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

      const outcome = await db.transaction((tx) =>
        runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
            actorId: request.auth!.userId,
            routeKey: 'POST /api/v1/files/invoices',
            idemKey,
            payload: { storeId, sha256, sizeBytes: buf.length, mimeType: detectedMime },
            statusCode: 201,
          },
          async () => {
            await putObjectToMinio(env, {
              objectKey,
              body: buf,
              contentType: detectedMime,
            });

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
                eventType: 'INVOICE_OCR_REQUESTED',
                aggregateType: 'UPLOADED_FILE',
                aggregateId: created!.id,
                payloadJson: {
                  fileId: created!.id,
                  objectKey,
                  mimeType: detectedMime,
                },
              });
            }

            const downloadUrl = createPresignedS3Url(env, {
              method: 'GET',
              objectKey: created!.objectKey,
              expiresInSec: 300,
            });

            return {
              ...created!,
              downloadUrl,
            };
          },
        ),
      );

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

      const expectedPrefix = `invoices/${orgId}/${body.storeId}/`;
      if (!body.objectKey.startsWith(expectedPrefix)) {
        throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Object key does not match org/store scope.');
      }

      const head = await headObjectInMinio(env, body.objectKey);
      if (!head.exists) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Uploaded object not found in storage.');
      }
      if (head.contentLength !== undefined && head.contentLength > env.MAX_UPLOAD_BYTES) {
        throw new AppError(413, ERROR_CODES.FILE_TOO_LARGE, 'Uploaded file exceeds size limit.');
      }

      const outcome = await db.transaction((tx) =>
        runWithIdempotencyTx(
          tx,
          {
            organisationId: orgId,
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
                mimeType: body.mimeType,
                sizeBytes: head.contentLength ?? body.sizeBytes,
                sha256: body.sha256.toLowerCase(),
                ocrStatus,
              })
              .returning();

            if (env.OCR_ENABLED) {
              await tx.insert(outboxEvents).values({
                organisationId: orgId,
                storeId: body.storeId,
                eventType: 'INVOICE_OCR_REQUESTED',
                aggregateType: 'UPLOADED_FILE',
                aggregateId: created!.id,
                payloadJson: {
                  fileId: created!.id,
                  objectKey: created!.objectKey,
                  mimeType: created!.mimeType,
                },
              });
            }

            const downloadUrl = createPresignedS3Url(env, {
              method: 'GET',
              objectKey: created!.objectKey,
              expiresInSec: 300,
            });

            return {
              ...created!,
              downloadUrl,
            };
          },
        ),
      );

      return sendIdempotentReply(reply, outcome);
    },
  );

  app.get(
    '/files/:fileId',
    { preHandler: [authenticate, requireRole(['OWNER', 'MANAGER', 'INVENTORY_CLERK'])] },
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

      await requireStoreAccess(db, request.auth!, file.storeId, [
        'OWNER',
        'MANAGER',
        'INVENTORY_CLERK',
      ]);

      const downloadUrl = createPresignedS3Url(env, {
        method: 'GET',
        objectKey: file.objectKey,
        expiresInSec: 300,
      });

      return reply.status(200).send({
        ...file,
        downloadUrl,
      });
    },
  );
}
