import type { Logger } from 'pino';
import type { Queryable } from '../db.js';

export type CatalogProductCandidate = {
  id: string;
  sku: string;
  barcode: string | null;
  name: string;
  base_unit: string;
  cost_price_minor: string | number;
  tax_rate_bps: number;
};

export interface InvoiceLineInput {
  rawText?: string;
  description?: string;
  sku?: string;
  barcode?: string;
  quantity?: string;
  unitPriceMinor?: number;
}

export interface MatchedInvoiceLine {
  sourceLine: InvoiceLineInput;
  productId: string | null;
  sku: string | null;
  productName: string | null;
  matchStrategy: 'BARCODE' | 'SKU' | 'TEXT_SIMILARITY' | 'UNMATCHED';
  confidence: number;
}

export interface InvoiceProcessingJobPayload {
  uploadedFileId?: string;
  fileId?: string;
  aggregateId?: string;
  organisationId: string;
  storeId?: string;
  rawText?: string;
  invoiceLines?: InvoiceLineInput[];
}

function normalizeTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2);
}

export function parseInvoiceTextLines(rawText: string): InvoiceLineInput[] {
  return rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const qtyMatch = line.match(/\bx\s*(\d+(?:\.\d{1,4})?)\b/i);
      const skuMatch = line.match(/\b([A-Z0-9]{2,}(?:-[A-Z0-9]+)+)\b/);
      return {
        rawText: line,
        description: line,
        ...(skuMatch?.[1] ? { sku: skuMatch[1] } : {}),
        ...(qtyMatch?.[1] ? { quantity: qtyMatch[1] } : {}),
      };
    });
}

export function matchInvoiceLinesToProducts(
  lines: InvoiceLineInput[],
  catalog: CatalogProductCandidate[],
): MatchedInvoiceLine[] {
  const byBarcode = new Map<string, CatalogProductCandidate>();
  const bySku = new Map<string, CatalogProductCandidate>();
  const tokenizedCatalog = catalog.map((p) => ({
    product: p,
    tokens: new Set(normalizeTokens(p.name)),
  }));

  for (const product of catalog) {
    if (product.barcode) {
      byBarcode.set(product.barcode.trim().toLowerCase(), product);
    }
    bySku.set(product.sku.trim().toLowerCase(), product);
  }

  return lines.map((line) => {
    if (line.barcode) {
      const exactBarcode = byBarcode.get(line.barcode.trim().toLowerCase());
      if (exactBarcode) {
        return {
          sourceLine: line,
          productId: exactBarcode.id,
          sku: exactBarcode.sku,
          productName: exactBarcode.name,
          matchStrategy: 'BARCODE',
          confidence: 1,
        };
      }
    }

    if (line.sku) {
      const exactSku = bySku.get(line.sku.trim().toLowerCase());
      if (exactSku) {
        return {
          sourceLine: line,
          productId: exactSku.id,
          sku: exactSku.sku,
          productName: exactSku.name,
          matchStrategy: 'SKU',
          confidence: 1,
        };
      }
    }

    const searchText = [line.description, line.rawText].filter(Boolean).join(' ');
    const queryTokens = normalizeTokens(searchText);
    for (const token of queryTokens) {
      const skuHit = bySku.get(token);
      if (skuHit) {
        return {
          sourceLine: line,
          productId: skuHit.id,
          sku: skuHit.sku,
          productName: skuHit.name,
          matchStrategy: 'SKU',
          confidence: 0.95,
        };
      }
    }

    let bestProduct: CatalogProductCandidate | null = null;
    let bestScore = 0;
    const queryTokenSet = new Set(queryTokens);

    for (const entry of tokenizedCatalog) {
      if (entry.tokens.size === 0 || queryTokenSet.size === 0) continue;
      let overlap = 0;
      for (const token of entry.tokens) {
        if (queryTokenSet.has(token)) overlap++;
      }
      const recall = overlap / entry.tokens.size;
      if (recall > bestScore) {
        bestScore = recall;
        bestProduct = entry.product;
      }
    }

    if (bestProduct && bestScore >= 0.4) {
      return {
        sourceLine: line,
        productId: bestProduct.id,
        sku: bestProduct.sku,
        productName: bestProduct.name,
        matchStrategy: 'TEXT_SIMILARITY',
        confidence: Number(bestScore.toFixed(2)),
      };
    }

    return {
      sourceLine: line,
      productId: null,
      sku: null,
      productName: null,
      matchStrategy: 'UNMATCHED',
      confidence: 0,
    };
  });
}

async function tryOllamaExtract(
  ollamaUrl: string,
  model: string,
  rawText: string,
  logger: Logger,
): Promise<string | null> {
  try {
    const endpoint = `${ollamaUrl.replace(/\/$/, '')}/api/generate`;
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        prompt: `Extract invoice line items (SKU, item name, quantity) as plain lines from:\n${rawText}`,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return null;
    const json = (await response.json()) as { response?: string };
    return typeof json.response === 'string' && json.response.trim().length > 0
      ? json.response
      : null;
  } catch (err) {
    logger.warn({ err }, 'Optional Ollama enrichment failed; using deterministic matcher');
    return null;
  }
}

export interface InvoiceProcessingResult {
  uploadedFileId: string;
  ocrStatus: 'COMPLETED' | 'SKIPPED' | 'NOT_FOUND';
  matchedCount: number;
  totalLines: number;
  aiUsed: boolean;
}

export async function handleInvoiceProcessing(
  deps: {
    db: Queryable;
    logger: Logger;
    aiEnabled: boolean;
    ollamaUrl?: string;
    ollamaModel?: string;
  },
  payload: InvoiceProcessingJobPayload,
): Promise<InvoiceProcessingResult> {
  const targetFileId = payload.uploadedFileId ?? payload.fileId ?? payload.aggregateId ?? '';
  if (!targetFileId) {
    return {
      uploadedFileId: '',
      ocrStatus: 'NOT_FOUND',
      matchedCount: 0,
      totalLines: 0,
      aiUsed: false,
    };
  }

  const fileRes = await deps.db.query<{
    id: string;
    organisation_id: string;
    object_key: string;
    ocr_status: string;
    ocr_draft_json: Record<string, unknown> | null;
  }>(
    `SELECT id, organisation_id, object_key, ocr_status, ocr_draft_json
     FROM uploaded_files
     WHERE id = $1 AND organisation_id = $2`,
    [targetFileId, payload.organisationId],
  );

  const file = fileRes.rows[0];
  if (!file) {
    return {
      uploadedFileId: targetFileId,
      ocrStatus: 'NOT_FOUND',
      matchedCount: 0,
      totalLines: 0,
      aiUsed: false,
    };
  }

  if (file.ocr_status === 'COMPLETED') {
    const prevItems = Array.isArray(file.ocr_draft_json?.matchedItems)
      ? file.ocr_draft_json.matchedItems.length
      : 0;
    return {
      uploadedFileId: file.id,
      ocrStatus: 'COMPLETED',
      matchedCount: prevItems,
      totalLines: prevItems,
      aiUsed: false,
    };
  }

  let effectiveText = payload.rawText ?? '';
  let aiUsed = false;

  if (deps.aiEnabled && effectiveText && deps.ollamaUrl && deps.ollamaModel) {
    const enriched = await tryOllamaExtract(
      deps.ollamaUrl,
      deps.ollamaModel,
      effectiveText,
      deps.logger,
    );
    if (enriched) {
      effectiveText = `${effectiveText}\n${enriched}`;
      aiUsed = true;
    }
  }

  const lines: InvoiceLineInput[] = [
    ...(payload.invoiceLines ?? []),
    ...(effectiveText ? parseInvoiceTextLines(effectiveText) : []),
  ];

  if (lines.length === 0 && !deps.aiEnabled) {
    const skippedDraft = {
      mode: 'deterministic',
      aiEnabled: false,
      reason: 'AI_ENABLED/OCR_ENABLED is false and no invoice text metadata supplied',
      matchedItems: [],
    };
    await deps.db.query(
      `UPDATE uploaded_files
       SET ocr_status = 'SKIPPED', ocr_draft_json = $2::jsonb
       WHERE id = $1`,
      [file.id, JSON.stringify(skippedDraft)],
    );
    return {
      uploadedFileId: file.id,
      ocrStatus: 'SKIPPED',
      matchedCount: 0,
      totalLines: 0,
      aiUsed: false,
    };
  }

  const productsRes = await deps.db.query<CatalogProductCandidate>(
    `SELECT id, sku, barcode, name, base_unit, cost_price_minor, tax_rate_bps
     FROM products
     WHERE organisation_id = $1 AND deleted_at IS NULL AND active = true`,
    [payload.organisationId],
  );

  const matched = matchInvoiceLinesToProducts(lines, productsRes.rows);
  const matchedCount = matched.filter((m) => m.productId !== null).length;

  const draft = {
    mode: aiUsed ? 'ollama+deterministic' : 'deterministic',
    aiEnabled: deps.aiEnabled,
    aiUsed,
    objectKey: file.object_key,
    matchedItems: matched,
  };

  await deps.db.query(
    `UPDATE uploaded_files
     SET ocr_status = 'COMPLETED', ocr_draft_json = $2::jsonb
     WHERE id = $1`,
    [file.id, JSON.stringify(draft)],
  );

  deps.logger.info(
    { uploadedFileId: file.id, matchedCount, totalLines: matched.length, aiUsed },
    'Processed uploaded invoice metadata',
  );

  return {
    uploadedFileId: file.id,
    ocrStatus: 'COMPLETED',
    matchedCount,
    totalLines: matched.length,
    aiUsed,
  };
}
