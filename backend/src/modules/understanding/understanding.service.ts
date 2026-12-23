import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  ExtractedHeader,
  ExtractedLine,
  ParsedDocument,
} from '@cd/contracts';
import { loadDefaultPack } from '@cd/vertical-packs';
import {
  ClassifyOutput,
  ExtractHeaderOutput,
  ExtractLinesOutput,
  MapColumnsOutput,
  ReadScanOutput,
} from '../llm/llm.types.js';
import { LlmService } from '../llm/llm.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS, QUEUES } from './pipeline.constants.js';
import { SidecarClient } from './sidecar.client.js';

function stripQuotedAndSig(body: string): string {
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    if (/^On .+ wrote:$/i.test(line.trim())) break;
    if (/^-{4,}\s*Original Message\s*-{4,}$/i.test(line.trim())) break;
    if (/^--\s*$/.test(line)) break;
    if (line.trim().startsWith('>')) continue;
    kept.push(line);
  }
  return kept.join('\n').trim();
}

function parseQtyAndUom(rawQty: string | undefined, rawUom: string | undefined): {
  qty: string | null;
  uomRaw: string | null;
} {
  const qRaw = (rawQty ?? '').trim();
  const uom = (rawUom ?? '').trim() || null;
  if (!qRaw) return { qty: null, uomRaw: uom };

  // Split combined e.g. "24ea", "2 bx" (§12.5)
  const combined = qRaw.match(/^([\d,]+(?:\.\d+)?)\s*([a-zA-Z]+)$/);
  if (combined) {
    const num = combined[1]!.replace(/,/g, '');
    if (/^\d+(?:\.\d+)?$/.test(num)) {
      return { qty: num, uomRaw: uom ?? combined[2]! };
    }
  }

  // Handle "1,000" -> "1000"
  const noCommas = qRaw.replace(/,/g, '');
  if (/^\d+(?:\.\d+)?$/.test(noCommas)) {
    return { qty: noCommas, uomRaw: uom };
  }
  return { qty: null, uomRaw: uom };
}

@Injectable()
export class UnderstandingService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    private readonly llm: LlmService,
    private readonly sidecar: SidecarClient,
    @InjectQueue(QUEUES.UNDERSTAND) private readonly understandQueue: Queue,
    @InjectQueue(QUEUES.CUSTOMERS) private readonly customersQueue: Queue,
  ) {}

  async runClassify(params: {
    tenantId: string;
    messageId: string;
    requestId: string;
    relatedQuoteId?: string | null;
    presetCustomerId?: string | null;
  }): Promise<string[]> {
    const msg = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const existing = await tx.rfq.findMany({ where: { message_id: params.messageId } });
      if (existing.length > 0) return null; // Idempotent guard
      return tx.message.findUnique({
        where: { id: params.messageId },
        include: { attachments: true },
      });
    });

    if (!msg) return [];

    const cleanedBody = stripQuotedAndSig(msg.body_text).slice(0, 4000);
    const { output } = await this.llm.run<ClassifyOutput>(
      'classify',
      {
        subject: msg.subject,
        body: cleanedBody,
        attachments: msg.attachments.map((a) => ({
          attachmentId: a.id,
          filename: a.filename,
          mimeType: a.mime_type,
        })),
        relatedQuoteId: params.relatedQuoteId ?? null,
      },
      { tenantId: params.tenantId },
    );

    const createdRfqIds: string[] = [];
    const toParse: Array<{ rfqId: string; intent: string }> = [];

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      for (let idx = 0; idx < output.requests.length; idx++) {
        const req = output.requests[idx]!;
        const lowConf = req.confidence < 0.6;
        const intent = lowConf ? 'NEW_RFQ' : req.intent;
        const status = intent === 'NOISE' ? 'closed' : lowConf ? 'needs_attention' : 'received';
        const rfqId = crypto.randomUUID();

        await tx.rfq.create({
          data: {
            id: rfqId,
            tenant_id: params.tenantId,
            message_id: msg.id,
            intent,
            split_index: idx,
            status,
            stage: 'understand.classify',
            customer_id: params.presetCustomerId ?? null,
            related_quote_id: params.relatedQuoteId ?? null,
            header: {
              summary: req.summary,
              attachmentIds: req.attachmentIds,
              needsAttention: lowConf,
            },
            received_at: msg.received_at,
          },
        });

        await tx.stageRun.create({
          data: {
            tenant_id: params.tenantId,
            rfq_id: rfqId,
            stage: 'understand.classify',
            attempt: 1,
            status: 'ok',
            output: req as unknown as object,
            started_at: new Date(),
            finished_at: new Date(),
          },
        });

        createdRfqIds.push(rfqId);
        if (intent === 'NEW_RFQ' || intent === 'QUOTE_REVISION' || intent === 'PURCHASE_ORDER') {
          toParse.push({ rfqId, intent });
        }
      }
    });

    for (const item of toParse) {
      await this.understandQueue.add(
        'understand.parse',
        { tenantId: params.tenantId, entityId: item.rfqId, requestId: params.requestId },
        { ...DEFAULT_JOB_OPTS, jobId: `parse:${params.tenantId}:${item.rfqId}` },
      );
    }

    return createdRfqIds;
  }

  async runParse(params: { tenantId: string; rfqId: string; requestId: string }): Promise<void> {
    const data = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({
        where: { id: params.rfqId },
        include: { message: { include: { attachments: true } } },
      });
      if (!rfq) return null;
      if (rfq.stage !== 'understand.classify' && rfq.stage !== 'intake.receive') return null; // Already parsed
      return rfq;
    });
    if (!data) return;

    const headerObj = (data.header ?? {}) as { attachmentIds?: string[] };
    const filterIds = headerObj.attachmentIds && headerObj.attachmentIds.length > 0
      ? new Set(headerObj.attachmentIds)
      : null;

    const attachments = filterIds
      ? data.message.attachments.filter((a) => filterIds.has(a.id))
      : data.message.attachments;

    const parsedDocs: ParsedDocument[] = [];
    const startedAt = new Date();

    for (const att of attachments) {
      const getUrl = await this.storage.getPresignedGetUrl(att.storage_key, 600);
      const parsed = await this.sidecar.parseAttachment({
        attachmentId: att.id,
        url: getUrl,
        filename: att.filename,
        mimeType: att.mime_type,
      });

      if (parsed.scanPages.length > 0) {
        const uploadUrls: Record<string, string> = {};
        const imageKeys: Record<number, string> = {};
        for (const sp of parsed.scanPages) {
          const imgKey = `scans/${params.tenantId}/${data.message_id}/${att.id}-p${sp.page}.png`;
          uploadUrls[String(sp.page)] = await this.storage.getPresignedPutUrl(imgKey, 'image/png', 600);
          imageKeys[sp.page] = imgKey;
        }
        await this.sidecar.renderPages({
          url: getUrl,
          pages: parsed.scanPages.map((s) => s.page),
          dpi: 200,
          uploadUrls,
        });
        for (const sp of parsed.scanPages) {
          sp.imageKey = imageKeys[sp.page] ?? '';
        }
      }

      await this.tenancy.withTenant(params.tenantId, async (tx) => {
        await tx.attachment.update({
          where: { id: att.id },
          data: { kind: parsed.kind, page_count: parsed.scanPages.length || parsed.textBlocks.length || null },
        });
      });

      parsedDocs.push(parsed);
    }

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      await tx.stageRun.create({
        data: {
          tenant_id: params.tenantId,
          rfq_id: params.rfqId,
          stage: 'understand.parse',
          attempt: 1,
          status: 'ok',
          output: parsedDocs as unknown as object,
          started_at: startedAt,
          finished_at: new Date(),
        },
      });
      await tx.rfq.update({
        where: { id: params.rfqId },
        data: { status: 'parsing', stage: 'understand.parse' },
      });
    });

    await this.understandQueue.add(
      'understand.extract',
      { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
      { ...DEFAULT_JOB_OPTS, jobId: `extract:${params.tenantId}:${params.rfqId}` },
    );
  }

  async runExtract(params: { tenantId: string; rfqId: string; requestId: string }): Promise<void> {
    const state = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({
        where: { id: params.rfqId },
        include: { message: true },
      });
      if (!rfq || rfq.stage !== 'understand.parse') return null;
      const parseRun = await tx.stageRun.findFirst({
        where: { rfq_id: params.rfqId, stage: 'understand.parse', status: 'ok' },
        orderBy: { attempt: 'desc' },
      });
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: params.tenantId } });
      return {
        rfq,
        parsedDocs: (parseRun?.output ?? []) as unknown as ParsedDocument[],
        packId: settings?.vertical_pack ?? 'fasteners',
      };
    });
    if (!state) return;

    const startedAt = new Date();
    const pack = loadDefaultPack(state.packId);
    const extractedLines: ExtractedLine[] = [];
    let lineNoCounter = 1;

    // 1. Extract tables deterministically after map_columns (ADR-009)
    for (const doc of state.parsedDocs) {
      for (const tbl of doc.tables) {
        const { output: colMap } = await this.llm.run<MapColumnsOutput>(
          'map_columns',
          { headers: tbl.headers, sampleRows: tbl.rows.slice(0, 8) },
          { tenantId: params.tenantId, rfqId: params.rfqId },
        );

        if (colMap.confidence.description < 0.5 && tbl.rows.length > 0) {
          // Rare fallback: chunked extract_lines in batches of 80 rows (§12.5)
          for (let offset = 0; offset < tbl.rows.length; offset += 80) {
            const chunk = tbl.rows.slice(offset, offset + 80);
            const textChunk = chunk.map((r) => r.join(' | ')).join('\n');
            const { output: ext } = await this.llm.run<ExtractLinesOutput>(
              'extract_lines',
              { body: textChunk },
              { tenantId: params.tenantId, rfqId: params.rfqId },
            );
            for (const l of ext.lines) {
              extractedLines.push({
                ...l,
                lineNo: lineNoCounter++,
                attributes: { ...pack.extract(l.rawText), ...l.attributes },
                source: { attachmentId: doc.attachmentId, sheet: tbl.ref.sheet, via: 'table' },
              });
            }
          }
          continue;
        }

        for (let rIdx = 0; rIdx < tbl.rows.length; rIdx++) {
          const row = tbl.rows[rIdx]!;
          const rowRef = tbl.rowRefs[rIdx] ?? tbl.ref;
          const descRaw = colMap.description !== null ? (row[colMap.description] ?? '').trim() : '';
          const pnRaw = colMap.partNumber !== null ? (row[colMap.partNumber] ?? '').trim() : '';
          const qtyCell = colMap.qty !== null ? (row[colMap.qty] ?? '').trim() : '';
          const uomCell = colMap.uom !== null ? (row[colMap.uom] ?? '').trim() : '';

          if (!descRaw && !pnRaw && !qtyCell) continue;

          const { qty, uomRaw } = parseQtyAndUom(qtyCell, uomCell);
          const rawText = [qtyCell, uomCell, pnRaw, descRaw].filter(Boolean).join(' ');
          const attrs = pack.extract(`${pnRaw} ${descRaw}`);

          extractedLines.push({
            lineNo: lineNoCounter++,
            rawText,
            qty,
            uomRaw,
            partNumberRaw: pnRaw || null,
            descriptionRaw: descRaw || null,
            attributes: attrs,
            source: {
              attachmentId: doc.attachmentId,
              sheet: rowRef.sheet,
              row: rowRef.row,
              page: rowRef.page,
              via: 'table',
            },
          });
        }
      }

      // 2. Digital PDF text blocks
      for (const tb of doc.textBlocks) {
        if (doc.tables.some((t) => t.ref.page === tb.ref.page)) continue;
        const { output: ext } = await this.llm.run<ExtractLinesOutput>(
          'extract_lines',
          { body: tb.text.slice(0, 12000) },
          { tenantId: params.tenantId, rfqId: params.rfqId },
        );
        for (const l of ext.lines) {
          extractedLines.push({
            ...l,
            lineNo: lineNoCounter++,
            attributes: { ...pack.extract(l.rawText), ...l.attributes },
            source: { attachmentId: doc.attachmentId, page: tb.ref.page, via: 'free_text' },
          });
        }
      }

      // 3. Scan pages via vision model (<= 4 pages/call, §12.4) + Phase 2 layout OCR boxes
      let ocrBoxes: Array<{ page: number; text: string; bbox: [number, number, number, number] }> = [];
      if (doc.scanPages.length > 0) {
        try {
          const attRow = await this.tenancy.withTenant(params.tenantId, (tx) =>
            tx.attachment.findUnique({ where: { id: doc.attachmentId } }),
          );
          if (attRow) {
            const url = await this.storage.getPresignedGetUrl(attRow.storage_key, 300);
            const ocrRes = await this.sidecar.ocrLayout({
              url,
              pages: doc.scanPages.map((s) => s.page),
            });
            ocrBoxes = ocrRes.blocks;
          }
        } catch {
          // Non-fatal fallback
        }
      }

      for (let i = 0; i < doc.scanPages.length; i += 4) {
        const batch = doc.scanPages.slice(i, i + 4);
        const imagesBase64: string[] = [];
        for (const sp of batch) {
          if (sp.imageKey) {
            const buf = await this.storage.getObjectBuffer(sp.imageKey);
            imagesBase64.push(buf.toString('base64'));
          }
        }
        const { output: scanOut } = await this.llm.run<ReadScanOutput>(
          'read_scan',
          { pages: batch.map((b) => b.page) },
          { tenantId: params.tenantId, rfqId: params.rfqId, imagesBase64 },
        );
        for (const l of scanOut.lines) {
          const matchedBox = ocrBoxes.find(
            (b) => b.page === batch[0]?.page && b.text.toLowerCase().includes((l.descriptionRaw ?? l.rawText).slice(0, 12).toLowerCase()),
          );
          extractedLines.push({
            ...l,
            lineNo: lineNoCounter++,
            attributes: { ...pack.extract(l.rawText), ...l.attributes },
            source: {
              attachmentId: doc.attachmentId,
              page: batch[0]?.page,
              ...(matchedBox ? { bbox: matchedBox.bbox } : {}),
              via: 'scan',
            },
          });
        }
      }
    }

    // 4. Free-text email body extraction (if body has content beyond attachment cover note, or no attachment lines)
    const cleanedBody = stripQuotedAndSig(state.rfq.message.body_text);
    let extractedHeader: ExtractedHeader = {
      customerHints: { companyName: null, accountNumber: null },
      contact: {
        name: state.rfq.message.sender_name,
        email: state.rfq.message.sender_address,
        phone: null,
      },
      shipTo: { raw: null },
      requestedDate: null,
      requestedDateRaw: null,
      buyerReference: null,
      quoteReference: null,
      notes: null,
    };

    if (cleanedBody.length > 0) {
      const { output: hdr } = await this.llm.run<ExtractHeaderOutput>(
        'extract_header',
        { body: cleanedBody.slice(0, 8000), subject: state.rfq.message.subject },
        { tenantId: params.tenantId, rfqId: params.rfqId },
      );
      extractedHeader = {
        ...hdr,
        contact: {
          name: hdr.contact.name ?? state.rfq.message.sender_name,
          email: hdr.contact.email ?? state.rfq.message.sender_address,
          phone: hdr.contact.phone,
        },
      };

      if (extractedLines.length === 0 || /also need|please add|line/i.test(cleanedBody)) {
        const bodyChunks: string[] = [];
        for (let c = 0; c < cleanedBody.length; c += 12000) {
          bodyChunks.push(cleanedBody.slice(c, c + 12000));
        }
        for (const chunk of bodyChunks) {
          const { output: bodyExt } = await this.llm.run<ExtractLinesOutput>(
            'extract_lines',
            { body: chunk },
            { tenantId: params.tenantId, rfqId: params.rfqId },
          );
          for (const l of bodyExt.lines) {
            const exists = extractedLines.some(
              (el) => el.rawText === l.rawText && el.qty === l.qty,
            );
            if (!exists) {
              extractedLines.push({
                ...l,
                lineNo: lineNoCounter++,
                attributes: { ...pack.extract(l.rawText), ...l.attributes },
                source: {
                  attachmentId: '00000000-0000-0000-0000-000000000000',
                  via: 'free_text',
                },
              });
            }
          }
        }
      }
    }

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      for (const l of extractedLines) {
        await tx.rfqLine.create({
          data: {
            tenant_id: params.tenantId,
            rfq_id: params.rfqId,
            line_no: l.lineNo,
            raw_text: l.rawText,
            qty: l.qty,
            uom_raw: l.uomRaw,
            part_number_raw: l.partNumberRaw,
            description_raw: l.descriptionRaw,
            attributes: l.attributes as object,
            source: l.source as object,
          },
        });
      }

      await tx.stageRun.create({
        data: {
          tenant_id: params.tenantId,
          rfq_id: params.rfqId,
          stage: 'understand.extract',
          attempt: 1,
          status: 'ok',
          output: { header: extractedHeader, lines: extractedLines } as unknown as object,
          started_at: startedAt,
          finished_at: new Date(),
        },
      });

      await tx.rfq.update({
        where: { id: params.rfqId },
        data: {
          status: 'extracted',
          stage: 'understand.extract',
          header: extractedHeader as unknown as object,
        },
      });
    });

    await this.customersQueue.add(
      'customers.resolve',
      { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
      { ...DEFAULT_JOB_OPTS, jobId: `cust:${params.tenantId}:${params.rfqId}` },
    );
  }
}
