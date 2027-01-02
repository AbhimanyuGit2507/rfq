import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import {
  ExtractedHeader,
  ExtractedLine,
  ParsedDocument,
} from '@cd/contracts';
import type { QuoteLine } from '@prisma/client';
import { DEFAULT_PACK, loadDefaultPack, withoutQuantity } from '@cd/vertical-packs';
import {
  ClassifyOutput,
  ExtractHeaderOutput,
  ExtractLinesOutput,
  MapColumnsOutput,
  ReadChangesOutput,
  ReadScanOutput,
} from '../llm/llm.types.js';
import { pastedFrom } from '../customers/buyer-of.js';
import { knownToQuote, type Sender } from '../customers/quote-sender.js';
import { LlmService } from '../llm/llm.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { checkChanges } from './buyer-changes.js';
import { cellInWords, mergeAttributes } from './line-attributes.js';
import { newText } from './message-text.js';
import { PARSED_INTENTS, QUEUES } from './pipeline.constants.js';
import { inTurn } from './turns.js';
import { lockRfqStage } from './rfq-lock.js';
import { FinalError } from './final-error.js';
import { chunks } from '../../common/chunks.js';
import { orderedQuantity, sureQuantity } from './quantity.js';
import { SidecarClient } from './sidecar.client.js';
import { groupHeading, isOutside, isRequirement, numberOf, repeatsHeadings, sameRow, sideHeading } from './table-rows.js';
import { asWritten, inOrderWritten, splitText } from './text-chunks.js';

const NO_ATTACHMENT = '00000000-0000-0000-0000-000000000000';
/** Cleaned body sent to classification. Longer bodies keep their start and end, with the gap marked. */
const CLASSIFY_BODY_LIMIT = 24_000;
/** An answer to a quote is short. Anything longer is read as a request. */
const ANSWER_LIMIT = 8_000;

function bodyForClassify(body: string): string {
  if (body.length <= CLASSIFY_BODY_LIMIT) return body;
  const half = CLASSIFY_BODY_LIMIT / 2;
  return `${body.slice(0, half)}\n[... ${body.length - 2 * half} characters left out ...]\n${body.slice(-half)}`;
}

const words = (text: string | null | undefined): string =>
  (text ?? '').toLowerCase().replace(/\s+/g, ' ').trim();

/** The body repeats an item that is already on the attachment. */
function sameItem(a: Pick<ExtractedLine, 'qty' | 'rawText' | 'partNumberRaw' | 'descriptionRaw'>, b: typeof a): boolean {
  if (Number(a.qty ?? NaN) !== Number(b.qty ?? NaN) && (a.qty !== null || b.qty !== null)) return false;
  if (words(a.rawText) === words(b.rawText)) return true;
  if (words(a.partNumberRaw) && words(a.partNumberRaw) === words(b.partNumberRaw)) return true;
  return Boolean(words(a.descriptionRaw)) && words(a.descriptionRaw) === words(b.descriptionRaw);
}

/** Fills empty header fields from a later source without replacing anything already found. */
function fillHeader(into: ExtractedHeader, from: ExtractedHeader): ExtractedHeader {
  return {
    customerHints: {
      companyName: into.customerHints.companyName ?? from.customerHints.companyName,
      accountNumber: into.customerHints.accountNumber ?? from.customerHints.accountNumber,
    },
    contact: {
      name: into.contact.name ?? from.contact.name,
      email: into.contact.email ?? from.contact.email,
      phone: into.contact.phone ?? from.contact.phone,
    },
    shipTo: { raw: into.shipTo.raw ?? from.shipTo.raw },
    requestedDate: into.requestedDate ?? from.requestedDate,
    requestedDateRaw: into.requestedDateRaw ?? from.requestedDateRaw,
    buyerReference: into.buyerReference ?? from.buyerReference,
    quoteReference: into.quoteReference ?? from.quoteReference,
    notes: into.notes ?? from.notes,
  };
}

/**
 * What the attached files say about the whole order. Their letterhead names companies and people on both
 * sides, so the sender stays who wrote the email. A purchase order's own number counts before one in the email.
 */
function withFileDetails(into: ExtractedHeader, files: ExtractedHeader[], isOrder: boolean): ExtractedHeader {
  const said = <T>(get: (h: ExtractedHeader) => T | null, mail: T | null) => {
    const inFile = files.map(get).find((v) => v !== null) ?? null;
    return isOrder ? (inFile ?? mail) : (mail ?? inFile);
  };
  return {
    ...into,
    buyerReference: said((h) => h.buyerReference, into.buyerReference),
    quoteReference: said((h) => h.quoteReference, into.quoteReference),
    shipTo: { raw: said((h) => h.shipTo.raw, into.shipTo.raw) },
    requestedDate: said((h) => h.requestedDate, into.requestedDate),
    requestedDateRaw: said((h) => h.requestedDateRaw, into.requestedDateRaw),
  };
}

const LOGO_BYTES = 20_000n;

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
    /** Classify again for this one request, reusing its row. */
    replayRfqId?: string | null;
  }): Promise<string[]> {
    const loaded = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const existing = await tx.rfq.findMany({ where: { message_id: params.messageId } });
      const target = params.replayRfqId ? existing.find((r) => r.id === params.replayRfqId) : undefined;
      if (params.replayRfqId ? target?.stage !== 'intake.receive' : existing.length > 0) {
        return { existing, msg: null, target: null };
      }
      const msg = await tx.message.findUnique({
        where: { id: params.messageId },
        include: { attachments: true },
      });
      return { existing, msg, target: target ?? null };
    });
    const { msg, target } = loaded;

    if (!msg) {
      // Classified on an earlier attempt that failed before every parse job was queued. Job ids are
      // fixed per request, so queueing one that is already there changes nothing.
      for (const rfq of loaded.existing) {
        if (rfq.stage === 'understand.classify' && rfq.status !== 'closed' && PARSED_INTENTS.includes(rfq.intent)) {
          await this.enqueueParse(params.tenantId, rfq.id, params.requestId);
        }
      }
      return loaded.existing.map((r) => r.id);
    }
    const relatedQuoteId = params.relatedQuoteId ?? target?.related_quote_id ?? null;

    const cleanedBody = bodyForClassify(newText(msg.subject, msg.body_text));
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
        relatedQuoteId,
      },
      { tenantId: params.tenantId },
    );

    // A file the model did not mention is opened with the first request, not left out in silence.
    // Small pictures are the logos under a signature.
    const mentioned = new Set(output.requests.flatMap((r) => r.attachmentIds));
    const missed = msg.attachments.filter(
      (a) => !mentioned.has(a.id) && !(a.mime_type.startsWith('image/') && a.size_bytes < LOGO_BYTES),
    );
    output.requests[0]?.attachmentIds.push(...missed.map((a) => a.id));

    const createdRfqIds: string[] = [];
    const toParse: string[] = [];
    // A replayed request takes its own part of the answer; the others from the same email are untouched.
    // When it is the only one so far, the rest of the email has no request yet and gets them now.
    const requests = target && loaded.existing.length > 1
      ? [{ idx: target.split_index, req: output.requests[target.split_index] ?? output.requests[0]! }]
      : output.requests.map((req, idx) => ({ idx, req }));

    const saved = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      // Another run of this job may have saved its answer meanwhile. Two would make every request twice.
      await tx.$queryRaw`SELECT 1 FROM public.messages WHERE id = ${msg.id}::uuid FOR UPDATE`;
      const now = await tx.rfq.findMany({ where: { message_id: msg.id }, select: { id: true, stage: true } });
      if (params.replayRfqId ? now.find((r) => r.id === params.replayRfqId)?.stage !== 'intake.receive' : now.length > 0) return false;
      // An answer to a quote goes to the rep who sent it.
      const quote = relatedQuoteId
        ? await tx.quotation.findUnique({ where: { id: relatedQuoteId }, select: { owner_user_id: true } })
        : null;
      const owner = quote?.owner_user_id ?? null;
      for (const { idx, req } of requests) {
        const lowConf = req.confidence < 0.6;
        const intent = lowConf ? 'NEW_RFQ' : req.intent;
        const status = intent === 'NOISE' ? 'closed' : lowConf ? 'needs_attention' : 'received';
        const own = target && (loaded.existing.length > 1 || idx === target.split_index);
        const rfqId = own ? target.id : crypto.randomUUID();
        const fields = {
          intent,
          status,
          stage: 'understand.classify',
          header: {
            summary: req.summary,
            attachmentIds: req.attachmentIds,
            needsAttention: lowConf,
          },
        };

        if (own) {
          await tx.rfq.update({ where: { id: rfqId }, data: fields });
        } else {
          await tx.rfq.create({
            data: {
              ...fields,
              id: rfqId,
              tenant_id: params.tenantId,
              message_id: msg.id,
              split_index: idx,
              customer_id: params.presetCustomerId ?? target?.customer_id ?? null,
              related_quote_id: relatedQuoteId,
              owner_user_id: owner ?? target?.owner_user_id ?? null,
              received_at: msg.received_at,
            },
          });
        }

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
        if (PARSED_INTENTS.includes(intent)) toParse.push(rfqId);
      }
      return true;
    });
    if (!saved) return this.runClassify(params);

    for (const rfqId of toParse) await this.enqueueParse(params.tenantId, rfqId, params.requestId);

    return createdRfqIds;
  }

  private async enqueueParse(tenantId: string, rfqId: string, requestId: string): Promise<void> {
    await this.understandQueue.add(
      'understand.parse',
      { tenantId, entityId: rfqId, requestId },
      await inTurn(this.tenancy, tenantId, `parse:${tenantId}:${rfqId}`, { rfqId }),
    );
  }

  private async enqueueExtract(params: { tenantId: string; rfqId: string; requestId: string }): Promise<void> {
    await this.understandQueue.add(
      'understand.extract',
      { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
      await inTurn(this.tenancy, params.tenantId, `extract:${params.tenantId}:${params.rfqId}`, { rfqId: params.rfqId }),
    );
  }

  private async enqueueCustomers(params: { tenantId: string; rfqId: string; requestId: string }): Promise<void> {
    await this.customersQueue.add(
      'customers.resolve',
      { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
      await inTurn(this.tenancy, params.tenantId, `cust:${params.tenantId}:${params.rfqId}`, { rfqId: params.rfqId }),
    );
  }

  async runParse(params: { tenantId: string; rfqId: string; requestId: string }): Promise<void> {
    const data = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({
        where: { id: params.rfqId },
        include: { message: { include: { attachments: true } } },
      });
      if (!rfq) return null;
      if (rfq.stage === 'understand.parse') return 'parsed' as const;
      if (rfq.stage !== 'understand.classify' && rfq.stage !== 'intake.receive') return null;
      // Extraction replaces rfq.header, so on a replay the attachment split comes from the stage record.
      const classified = await tx.stageRun.findFirst({
        where: { rfq_id: params.rfqId, stage: 'understand.classify', status: 'ok' },
        orderBy: { started_at: 'desc' },
      });
      return { ...rfq, classified: (classified?.output ?? {}) as { attachmentIds?: string[] } };
    });
    if (!data) return;
    if (data === 'parsed') {
      // Saved on an earlier attempt that failed before the next job was queued.
      await this.enqueueExtract(params);
      return;
    }

    const attachmentIds = data.classified.attachmentIds ?? [];
    const filterIds = attachmentIds.length > 0 ? new Set(attachmentIds) : null;

    const attachments = filterIds
      ? data.message.attachments.filter((a) => filterIds.has(a.id))
      : data.message.attachments;

    const parsedDocs: ParsedDocument[] = [];
    const startedAt = new Date();
    let unread: FinalError | null = null;

    for (const att of attachments) {
      const getUrl = await this.storage.getPresignedGetUrl(att.storage_key, 600);
      let parsed: ParsedDocument;
      try {
        parsed = await this.sidecar.parseAttachment({
          attachmentId: att.id,
          url: getUrl,
          filename: att.filename,
          mimeType: att.mime_type,
        });
        parsed.warnings = parsed.warnings.map((w) => `“${att.filename}”: ${w}.`);
      } catch (err) {
        // One bad file does not hold up the rest. An order has to be read whole, so it stops there.
        if (!(err instanceof FinalError) || data.intent === 'PURCHASE_ORDER') throw err;
        unread = err;
        parsedDocs.push({ attachmentId: att.id, kind: 'other', tables: [], textBlocks: [], scanPages: [], warnings: [err.message] });
        continue;
      }

      if (parsed.scanPages.length > 0) {
        const uploadUrls: Record<string, string> = {};
        const imageKeys: Record<number, string> = {};
        for (const sp of parsed.scanPages) {
          const imgKey = `scans/${params.tenantId}/${data.message_id}/${att.id}-p${sp.page}.png`;
          uploadUrls[String(sp.page)] = await this.storage.getPresignedPutUrl(imgKey, 'image/png', 600);
          imageKeys[sp.page] = imgKey;
        }
        try {
          await this.sidecar.renderPages({
            url: getUrl,
            pages: parsed.scanPages.map((s) => s.page),
            dpi: 200,
            uploadUrls,
          });
          for (const sp of parsed.scanPages) {
            sp.imageKey = imageKeys[sp.page] ?? '';
          }
        } catch (err) {
          if (!(err instanceof FinalError)) throw err;
          const problem = new FinalError(`“${att.filename}”: ${err.message}`);
          if (data.intent === 'PURCHASE_ORDER') throw problem;
          // What could be read of it still counts.
          unread = problem;
          parsed.scanPages = [];
          parsed.warnings.push(problem.message);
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
    const nothingElse =
      parsedDocs.every((d) => d.tables.length + d.textBlocks.length + d.scanPages.length === 0) &&
      !/\d/.test(newText(data.message.subject, data.message.body_text));
    if (unread && nothingElse) throw unread;

    const saved = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      if ((await lockRfqStage(tx, params.rfqId)) !== data.stage) return false;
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
      return true;
    });
    if (!saved) return this.runParse(params);

    await this.enqueueExtract(params);
  }

  /** The quote an email answers in words alone. A file with it is a request to read like any other. */
  private async quoteAnsweredBy(
    tx: TenantTx,
    rfq: { intent: string; message_id: string; related_quote_id: string | null; header: unknown; message: Sender },
  ) {
    if (!rfq.related_quote_id || rfq.intent === 'PURCHASE_ORDER' || (rfq.header as { separate?: boolean }).separate) return null;
    const files = await tx.attachment.count({
      where: { message_id: rfq.message_id, OR: [{ NOT: { mime_type: { startsWith: 'image/' } } }, { size_bytes: { gte: LOGO_BYTES } }] },
    });
    if (files > 0) return null;
    const quote = await tx.quotation.findUnique({ where: { id: rfq.related_quote_id } });
    // From somebody else it is a request of its own, which a person ties to a customer.
    if (!quote || !(await knownToQuote(tx, quote.id, rfq.message))) return null;
    const lines = await tx.quoteLine.findMany({
      where: { version: { quotation_id: quote.id, version: quote.current_version }, is_freight: false },
      orderBy: { line_no: 'asc' },
    });
    return { customerId: quote.customer_id, lines };
  }

  /** Reads an answer to a quote as changes to that quote, for the rep to apply. False when it is a request of its own. */
  private async saveChanges(params: {
    tenantId: string;
    rfqId: string;
    startedAt: Date;
    rfq: { header: unknown; message: { subject: string | null; body_text: string } };
    quote: { customerId: string | null; lines: QuoteLine[] };
  }): Promise<boolean> {
    const body = newText(params.rfq.message.subject, params.rfq.message.body_text);
    if (body === '' || body.length > ANSWER_LIMIT) return false;
    const lines = params.quote.lines.map((l) => ({
      lineNo: l.line_no,
      qty: (l.requested_qty ?? l.qty).toString(),
      uom: l.requested_uom ?? l.uom,
      item: l.description_snapshot ?? l.raw_buyer_text ?? '',
      buyerText: l.raw_buyer_text,
    }));
    const { output } = await this.llm.run<ReadChangesOutput>(
      'read_changes',
      { body, quoteLines: lines },
      { tenantId: params.tenantId, rfqId: params.rfqId },
    );
    if (output.separateRequest) return false;
    const found = checkChanges(output.changes, lines, body);
    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      if ((await lockRfqStage(tx, params.rfqId)) !== 'understand.parse') return;
      await tx.stageRun.create({
        data: {
          tenant_id: params.tenantId,
          rfq_id: params.rfqId,
          stage: 'understand.extract',
          attempt: 1,
          status: 'ok',
          output: output as unknown as object,
          started_at: params.startedAt,
          finished_at: new Date(),
        },
      });
      await tx.rfq.update({
        where: { id: params.rfqId },
        data: {
          status: 'needs_attention',
          stage: 'understand.extract',
          customer_id: params.quote.customerId,
          header: { ...(params.rfq.header as object), ...found } as object,
        },
      });
    });
    return true;
  }

  async runExtract(params: { tenantId: string; rfqId: string; requestId: string }): Promise<void> {
    const state = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({
        where: { id: params.rfqId },
        include: { message: true },
      });
      if (rfq?.stage === 'understand.extract') return (rfq.header as { changes?: unknown } | null)?.changes ? null : ('extracted' as const);
      if (!rfq || rfq.stage !== 'understand.parse') return null;
      const parseRun = await tx.stageRun.findFirst({
        where: { rfq_id: params.rfqId, stage: 'understand.parse', status: 'ok' },
        orderBy: { started_at: 'desc' },
      });
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: params.tenantId } });
      // One email can hold several requests; each then has to be told which part of the body is its own.
      let request: string | undefined;
      const several = (await tx.rfq.count({ where: { message_id: rfq.message_id } })) > 1;
      if (several) {
        const classified = await tx.stageRun.findFirst({
          where: { rfq_id: params.rfqId, stage: 'understand.classify', status: 'ok' },
          orderBy: { started_at: 'desc' },
        });
        request = (classified?.output as { summary?: string } | null)?.summary;
      }
      const answered = !several && (await this.quoteAnsweredBy(tx, rfq));
      return {
        rfq,
        request,
        answered,
        parsedDocs: (parseRun?.output ?? []) as unknown as ParsedDocument[],
        packId: settings?.vertical_pack ?? DEFAULT_PACK,
      };
    });
    if (!state) return;
    if (state === 'extracted') {
      await this.enqueueCustomers(params);
      return;
    }

    const startedAt = new Date();
    if (state.answered && (await this.saveChanges({ ...params, startedAt, rfq: state.rfq, quote: state.answered }))) return;
    const pack = loadDefaultPack(state.packId);
    const attributeKeys = pack.spec.attributes.map((a) => a.key);
    const llmOpts = { tenantId: params.tenantId, rfqId: params.rfqId };
    const extractedLines: ExtractedLine[] = [];
    const scanHeaders: ExtractedHeader[] = [];
    let lineNoCounter = 1;

    const addModelLine = (l: ExtractLinesOutput['lines'][number], source: ExtractedLine['source']) => {
      const text = withoutQuantity({ raw_text: l.rawText, qty: l.qty, uom_raw: l.uomRaw }, pack);
      extractedLines.push({
        lineNo: lineNoCounter++,
        rawText: l.rawText,
        qty: sureQuantity(l.qty, l.rawText),
        uomRaw: l.uomRaw,
        partNumberRaw: l.partNumberRaw,
        descriptionRaw: l.descriptionRaw,
        attributes: mergeAttributes(pack, pack.extract(text), l.attributes, text, l.partNumberRaw),
        source,
      });
    };
    const linesFromText = async (text: string) => {
      const found: ExtractLinesOutput['lines'] = [];
      for (const body of splitText(text)) {
        const { output } = await this.llm.run<ExtractLinesOutput>(
          'extract_lines',
          { body, attributeKeys, ...(state.request ? { request: state.request } : {}) },
          llmOpts,
        );
        found.push(...inOrderWritten(body, output.lines.map(asWritten)));
      }
      return found;
    };

    // 1. Extract tables deterministically after map_columns (ADR-009)
    for (const doc of state.parsedDocs) {
      let heading = '';
      let headingNumber: ReturnType<typeof numberOf> = null;
      let headingsOf: string[] = [];
      for (const tbl of doc.tables) {
        // A list that runs on over the page stays under its last heading.
        if (!sameRow(headingsOf, tbl.headers)) {
          heading = '';
          headingNumber = null;
        }
        headingsOf = tbl.headers;
        const { output: colMap } = await this.llm.run<MapColumnsOutput>(
          'map_columns',
          { headers: tbl.headers, sampleRows: tbl.rows.slice(0, 8), attributeKeys },
          llmOpts,
        );

        const hasPartColumn = colMap.partNumber !== null || colMap.customerPartNumber !== null;
        if (colMap.confidence.description < 0.5 && !hasPartColumn && tbl.rows.length > 0) {
          // Rare fallback: chunked extract_lines in batches of 80 rows (§12.5)
          // The first row is included: without recognised columns it may be an item and not a heading.
          const all = [tbl.headers, ...tbl.rows];
          for (let offset = 0; offset < all.length; offset += 80) {
            const chunk = all.slice(offset, offset + 80);
            for (const l of await linesFromText(chunk.map((r) => r.join(' | ')).join('\n'))) {
              addModelLine(l, { attachmentId: doc.attachmentId, sheet: tbl.ref.sheet, page: tbl.ref.page, via: 'table' });
            }
          }
          continue;
        }

        for (let rIdx = 0; rIdx < tbl.rows.length; rIdx++) {
          const row = tbl.rows[rIdx]!;
          if (repeatsHeadings(row, tbl.headers, colMap)) continue;
          const newHeading = groupHeading(row, colMap, tbl.rows[rIdx + 1]);
          if (newHeading !== null) {
            heading = newHeading;
            headingNumber = numberOf(row, tbl.rows[rIdx + 1], colMap.qty);
            continue;
          }
          if (isOutside(row, headingNumber)) {
            heading = '';
            headingNumber = null;
          }
          const rowRef = tbl.rowRefs[rIdx] ?? tbl.ref;
          const cell = (col: number | null) => (col !== null ? (row[col] ?? '').trim() : '');
          const descRaw = cell(colMap.description);
          const pnRaw = cell(colMap.partNumber);
          const custPnRaw = cell(colMap.customerPartNumber);
          const qtyCell = cell(colMap.qty);
          const uomCell = cell(colMap.uom);

          if (!descRaw && !pnRaw && !custPnRaw && !qtyCell) continue;

          // Size, material and similar columns belong to the item just as the description does.
          const stated = Object.fromEntries(
            Object.entries(colMap.attributes)
              .map(([key, col]) => [key, cell(col)] as const)
              .filter(([, value]) => value !== ''),
          );
          const under = sideHeading(row, tbl.headers, colMap) || heading;
          const metric = /\bm\d/i.test([descRaw, ...Object.values(stated)].join(' '));
          const inDescription = ` ${descRaw.toLowerCase()} `;
          const description = [
            // Under "Tees", a line that only says 8" x 6" is a tee.
            words(descRaw).includes(words(under)) ? '' : under,
            descRaw,
            ...Object.entries(stated)
              .filter(([, v]) => !inDescription.includes(` ${v.toLowerCase()} `))
              .map(([key, v]) => cellInWords(pack, key, v, metric)),
          ]
            .filter(Boolean)
            .join(' ');

          const { qty, unit } = orderedQuantity(qtyCell, uomCell);
          extractedLines.push({
            lineNo: lineNoCounter++,
            rawText: [qtyCell, uomCell, pnRaw, custPnRaw, description].filter(Boolean).join(' '),
            qty,
            uomRaw: unit,
            partNumberRaw: pnRaw || custPnRaw || null,
            descriptionRaw: description || null,
            attributes: mergeAttributes(pack, pack.extract(`${pnRaw} ${description}`), {
              ...stated,
              customerPartNumber: custPnRaw,
              unitPrice: cell(colMap.unitPrice),
            }),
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

      // 2. Digital PDF text. On a page with a table this is only what stands outside the table.
      for (const tb of doc.textBlocks) {
        for (const l of await linesFromText(tb.text)) {
          addModelLine(l, { attachmentId: doc.attachmentId, page: tb.ref.page, via: 'free_text' });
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

      const readable = doc.scanPages.filter((sp) => sp.imageKey);
      // Three pictures at a time is what every provider takes.
      for (let i = 0; i < readable.length; i += 3) {
        const batch = readable.slice(i, i + 3);
        const pages = batch.map((b) => b.page);
        const imagesBase64: string[] = [];
        for (const sp of batch) {
          imagesBase64.push((await this.storage.getObjectBuffer(sp.imageKey)).toString('base64'));
        }
        const { output: scanOut } = await this.llm.run<ReadScanOutput>(
          'read_scan',
          { pages, attributeKeys },
          { ...llmOpts, imagesBase64 },
        );
        if (scanOut.header) scanHeaders.push(scanOut.header);
        for (const l of scanOut.lines) {
          const needle = (l.descriptionRaw ?? l.rawText).slice(0, 12).toLowerCase();
          const statedPage = pages.length === 1 ? pages[0] : pages.find((p) => p === l.page);
          const boxes = ocrBoxes.filter(
            (b) => (statedPage ? b.page === statedPage : pages.includes(b.page)) && b.text.toLowerCase().includes(needle),
          );
          // Without a page from the model, the text itself has to be on exactly one page.
          const page = statedPage ?? (new Set(boxes.map((b) => b.page)).size === 1 ? boxes[0]!.page : undefined);
          addModelLine(l, {
            attachmentId: doc.attachmentId,
            page,
            ...(page && boxes[0] ? { bbox: boxes[0].bbox } : {}),
            via: 'scan',
          });
        }
      }
    }

    // What a file says before its items: the number of the order, the address, the date.
    const readFileHeads = async (): Promise<ExtractedHeader[]> => {
      const heads = state.parsedDocs.flatMap((d) => [d.tables[0]?.above ?? '', ...d.textBlocks.filter((b) => (b.ref.page ?? 1) === 1).map((b) => b.text)]);
      const body = splitText(heads.filter((h) => /\d/.test(h)).join('\n\n'))[0];
      if (!body) return [];
      return [(await this.llm.run<ExtractHeaderOutput>('extract_header', { body, subject: state.rfq.message.subject }, llmOpts)).output];
    };

    // 4. Email body: header details, and any items written there as well as on an attachment
    const cleanedBody = newText(state.rfq.message.subject, state.rfq.message.body_text);
    let extractedHeader: ExtractedHeader = {
      customerHints: { companyName: null, accountNumber: null },
      contact: { name: null, email: null, phone: null },
      shipTo: { raw: null },
      requestedDate: null,
      requestedDateRaw: null,
      buyerReference: null,
      quoteReference: null,
      notes: null,
    };

    if (cleanedBody.length > 0) {
      for (const body of splitText(cleanedBody)) {
        const { output: hdr } = await this.llm.run<ExtractHeaderOutput>(
          'extract_header',
          { body, subject: state.rfq.message.subject },
          llmOpts,
        );
        extractedHeader = fillHeader(extractedHeader, hdr);
      }

      const attachmentLines = [...extractedLines];
      for (const l of await linesFromText(cleanedBody)) {
        if (attachmentLines.some((al) => sameItem(al, l))) continue;
        addModelLine(l, { attachmentId: NO_ATTACHMENT, via: 'free_text' });
      }
    }
    for (const hdr of scanHeaders) extractedHeader = fillHeader(extractedHeader, hdr);
    extractedHeader = withFileDetails(extractedHeader, [...scanHeaders, ...(await readFileHeads())], state.rfq.intent === 'PURCHASE_ORDER');
    // A colleague who pastes a request is not the buyer. The text may say who is.
    const from =
      state.rfq.message.channel === 'UPLOAD'
        ? pastedFrom(state.rfq.message.body_text)
        : { name: state.rfq.message.sender_name, address: state.rfq.message.sender_address };
    extractedHeader.contact.email ??= from.address;
    extractedHeader.contact.name ??= from.name;

    // A tender describes its goods over many pages. Beside lines with quantities, those are rules and not items.
    const requirements: string[] = [];
    if (extractedLines.some((l) => l.qty !== null)) {
      const items = extractedLines.filter((l) => {
        if (l.source.via === 'table' || !isRequirement(l)) return true;
        requirements.push(l.rawText.replace(/\s+/g, ' ').trim().slice(0, 300));
        return false;
      });
      extractedLines.splice(0, extractedLines.length, ...items.map((l, i) => ({ ...l, lineNo: i + 1 })));
    }

    const fileProblems = state.parsedDocs.flatMap((d) => d.warnings);
    const saved = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      if ((await lockRfqStage(tx, params.rfqId)) !== 'understand.parse') return false;
      for (const some of chunks(extractedLines)) {
        await tx.rfqLine.createMany({
          data: some.map((l) => ({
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
          })),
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
          header: { ...extractedHeader, ...(fileProblems.length > 0 ? { fileProblems } : {}), ...(requirements.length > 0 ? { requirements } : {}) },
        },
      });
      return true;
    });
    if (!saved) return this.runExtract(params);

    await this.llm.finished(params.rfqId);
    await this.enqueueCustomers(params);
  }
}
