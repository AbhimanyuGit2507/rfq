import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { type Attachment, type ParsedMail, simpleParser } from 'mailparser';
import sanitizeHtml from 'sanitize-html';
import { sha256Hex } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { keyName, storable } from '../../common/storable.js';
import { knownToQuote } from '../customers/quote-sender.js';
import { BUYER_REPLIED, FollowupsService } from '../followups/followups.service.js';
import { htmlToText } from './html-text.js';
import { OperatorAlarms } from '../operator/alarms.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';
import { StorageService } from '../storage/storage.service.js';
import { assertUploadKey } from '../storage/tenant-keys.js';
import { assertCustomer } from '../tenancy/belongs.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS, QUEUES } from '../understanding/pipeline.constants.js';
import { inTurn } from '../understanding/turns.js';
import { senderCheck } from './sender-check.js';

/** What a message is about, however often it was answered or passed on. */
const topicOf = (subject: string | null | undefined) =>
  (subject ?? '').replace(/^(\s*(re|fw|fwd|aw|wg)\s*:)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();

export function cleanEmailBodyForFingerprint(body: string): string {
  // Strip quoted history and normalize whitespace (§11.3, §12.6)
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  for (const line of lines) {
    if (/^On .+ wrote:$/i.test(line.trim())) break;
    if (/^-{4,}\s*Original Message\s*-{4,}$/i.test(line.trim())) break;
    if (/^--\s*$/.test(line)) break;
    if (line.trim().startsWith('>')) continue;
    kept.push(line);
  }
  return kept.join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function sanitiseEmailHtml(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: [
      'p', 'br', 'b', 'strong', 'i', 'em', 'u', 'ul', 'ol', 'li',
      'table', 'thead', 'tbody', 'tr', 'th', 'td', 'div', 'span', 'blockquote',
    ],
    allowedAttributes: {
      td: ['colspan', 'rowspan'],
      th: ['colspan', 'rowspan'],
    },
    disallowedTagsMode: 'discard',
  });
}

/** Messages inside messages inside messages. Nobody forwards deeper than this. */
const MAX_NESTED = 3;

const textOf = (mail: ParsedMail): string => (mail.text?.trim() ? mail.text : htmlToText(mail.html || ''));

/** What an email says and brings. A message attached to it counts as if it had been forwarded, with its own files. */
async function unfold(mail: ParsedMail, depth = 0): Promise<{ text: string; files: Attachment[] }> {
  const texts = [textOf(mail)];
  const files: Attachment[] = [];
  for (const file of mail.attachments) {
    if (file.contentType !== 'message/rfc822' || depth >= MAX_NESTED) {
      files.push(file);
      continue;
    }
    const inner = await simpleParser(file.content, { skipHtmlToText: true });
    const opened = await unfold(inner, depth + 1);
    texts.push(`---------- Forwarded message ----------\nFrom: ${inner.from?.text ?? ''}\nSubject: ${inner.subject ?? ''}\n\n${opened.text}`);
    files.push(...opened.files);
  }
  return { text: texts.filter((t) => t.trim()).join('\n\n'), files };
}

const MAX_ATTACHMENT_BYTES = 40 * 1024 * 1024;

/** The same words again within this time are the same request sent twice. */
const SAME_CONTENT_HOURS = 24;

@Injectable()
export class IntakeService {
  constructor(
    private readonly platform: PlatformService,
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    private readonly followups: FollowupsService,
    private readonly alarms: OperatorAlarms,
    private readonly redis: RedisService,
    @InjectQueue(QUEUES.INTAKE) private readonly intakeQueue: Queue,
    @InjectQueue(QUEUES.UNDERSTAND) private readonly understandQueue: Queue,
  ) {}

  async handleInboundWebhook(params: {
    recipient: string;
    rawMime: Buffer;
    requestId: string;
  }): Promise<{ status: 'accepted' | 'quarantined'; tenantId?: string; rawKey: string }> {
    const route = await this.platform.resolveIntake(params.recipient);
    const now = new Date();
    const yyyy = String(now.getUTCFullYear());
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
    const id = crypto.randomUUID();

    if (!route) {
      const quarantineKey = `quarantine/${yyyy}/${mm}/${id}.eml`;
      await this.storage.putObject(quarantineKey, params.rawMime, 'message/rfc822');
      const address = params.recipient.trim().toLowerCase().slice(0, 320);
      await this.platform.noteUnknownMail(address);
      logJson('warn', 'Mail came in for an unknown address', { address, rawKey: quarantineKey });
      await this.alarms.raise(
        'unknown-mail',
        'Mail came in for an address that belongs to nobody',
        [
          `It was sent to ${address}. No customer has this address, or their workspace is switched off, so it was not read.`,
          'It may be spam, or the address was mistyped in the rule that forwards a customer’s mail. The email is kept for 30 days.',
        ],
        'This email comes at most once a day. The super admin panel lists every such address.',
      );
      return { status: 'quarantined', rawKey: quarantineKey };
    }

    const rawKey = `raw/${route.tenant_id}/${yyyy}/${mm}/${id}.eml`;
    await this.storage.putObject(rawKey, params.rawMime, 'message/rfc822');

    const jobId = `intake:${route.tenant_id}:${sha256Hex(params.rawMime).slice(0, 24)}`;
    await this.intakeQueue.add(
      'intake.receive',
      {
        tenantId: route.tenant_id,
        mailboxId: route.mailbox_id,
        channel: 'REDIRECT',
        rawKey,
        requestId: params.requestId,
      },
      { ...DEFAULT_JOB_OPTS, jobId, priority: await this.arrivalTurn(route.tenant_id) },
    );

    return { status: 'accepted', tenantId: route.tenant_id, rawKey };
  }

  async createUploadSession(params: {
    tenantId: string;
    files: Array<{ filename: string; mimeType: string; sizeBytes: number }>;
  }): Promise<{
    uploadId: string;
    uploads: Array<{ attachmentId: string; filename: string; storageKey: string; putUrl: string }>;
  }> {
    const uploadId = crypto.randomUUID();
    const now = new Date();
    const yyyy = String(now.getUTCFullYear());
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');

    const uploads = await Promise.all(
      params.files.map(async (f) => {
        if (f.sizeBytes > MAX_ATTACHMENT_BYTES) {
          throw new AppError('VALIDATION_FAILED', `File ${f.filename} exceeds 40 MB limit`, HttpStatus.BAD_REQUEST);
        }
        const attachmentId = crypto.randomUUID();
        const storageKey = `att/${params.tenantId}/${yyyy}/${mm}/${attachmentId}-${keyName(f.filename)}`;
        const putUrl = await this.storage.getPresignedPutUrl(storageKey, f.mimeType);
        return { attachmentId, filename: f.filename, storageKey, putUrl };
      }),
    );

    return { uploadId, uploads };
  }

  async completeUpload(params: {
    tenantId: string;
    userId: string;
    userEmail: string;
    userName: string;
    uploadId: string;
    subject?: string;
    bodyText?: string;
    customerId?: string;
    files: Array<{ attachmentId: string; filename: string; mimeType: string; sizeBytes: number; storageKey: string }>;
    requestId: string;
  }): Promise<{ messageId: string; rfqIds: string[] }> {
    for (const f of params.files) assertUploadKey(params.tenantId, f.attachmentId, f.storageKey);

    // The browser asks again after an error. The upload is then already saved, and what may be
    // missing is only its place in the queue.
    const uploadRef = `upload:${params.uploadId}`;
    const saved = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      await assertCustomer(tx, params.customerId);
      return tx.message.findFirst({
        where: { channel: 'UPLOAD', external_message_id: uploadRef },
        include: { rfqs: { select: { id: true } } },
      });
    });
    if (saved) {
      if (saved.rfqs.length === 0) {
        await this.enqueueClassify({
          tenantId: params.tenantId,
          messageId: saved.id,
          requestId: params.requestId,
          presetCustomerId: params.customerId ?? null,
        });
      }
      return { messageId: saved.id, rfqIds: saved.rfqs.map((r) => r.id) };
    }

    const msgId = crypto.randomUUID();
    const rawKey = `raw/${params.tenantId}/upload/${msgId}.json`;
    await this.storage.putObject(rawKey, JSON.stringify({ uploadId: params.uploadId }), 'application/json');

    const fileHashes: string[] = [];
    const fileSizes: number[] = [];
    for (const f of params.files) {
      // The size declared when the upload began is not binding on what was sent.
      if ((await this.storage.sizeOf(f.storageKey)) > MAX_ATTACHMENT_BYTES) {
        throw new AppError('VALIDATION_FAILED', `File ${f.filename} exceeds 40 MB limit`, HttpStatus.BAD_REQUEST);
      }
      const buf = await this.storage.getObjectBuffer(f.storageKey);
      fileHashes.push(sha256Hex(buf));
      fileSizes.push(buf.length);
    }
    const contentFp = sha256Hex(
      `${params.tenantId}|${params.userEmail.toLowerCase()}|${cleanEmailBodyForFingerprint(params.bodyText ?? '')}|${[...fileHashes].sort().join(',')}`,
    );

    let mailboxId = '';
    let duplicateOfMessageId: string | null = null;

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      let mb = await tx.mailbox.findFirst({ where: { kind: 'upload' } });
      if (!mb) {
        mb = await tx.mailbox.create({
          data: {
            tenant_id: params.tenantId,
            kind: 'upload',
            display_address: 'manual-upload',
            intake_address: `upload-${params.tenantId.slice(0, 8)}@local`,
          },
        });
      }
      mailboxId = mb.id;

      await tx.message.create({
        data: {
          id: msgId,
          tenant_id: params.tenantId,
          mailbox_id: mailboxId,
          channel: 'UPLOAD',
          external_message_id: uploadRef,
          sender_address: params.userEmail,
          sender_name: params.userName,
          subject: params.subject ?? (params.files[0]?.filename ? `Upload: ${params.files[0].filename}` : 'Pasted email'),
          body_text: params.bodyText ?? '',
          raw_key: rawKey,
          received_at: new Date(),
        },
      });

      for (let i = 0; i < params.files.length; i++) {
        const f = params.files[i]!;
        await tx.attachment.create({
          data: {
            id: f.attachmentId,
            tenant_id: params.tenantId,
            message_id: msgId,
            filename: f.filename,
            mime_type: f.mimeType,
            size_bytes: BigInt(fileSizes[i]!),
            storage_key: f.storageKey,
            sha256: fileHashes[i]!,
          },
        });
      }

      duplicateOfMessageId = await this.sameContentAs(tx, params.tenantId, contentFp, msgId);
    });

    if (duplicateOfMessageId) {
      const rfqId = crypto.randomUUID();
      await this.tenancy.withTenant(params.tenantId, async (tx) => {
        await tx.rfq.create({
          data: {
            id: rfqId,
            tenant_id: params.tenantId,
            message_id: msgId,
            intent: 'NEW_RFQ',
            status: 'closed',
            stage: 'intake.receive',
            failure_code: 'duplicate',
            duplicate_of_id: duplicateOfMessageId,
            received_at: new Date(),
          },
        });
      });
      await this.resumeOriginal(params.tenantId, duplicateOfMessageId, params.requestId);
      return { messageId: msgId, rfqIds: [rfqId] };
    }

    await this.enqueueClassify({
      tenantId: params.tenantId,
      messageId: msgId,
      requestId: params.requestId,
      presetCustomerId: params.customerId ?? null,
    });

    return { messageId: msgId, rfqIds: [] };
  }

  /** How many emails this distributor got within the minute: a pile of theirs lets a single one of somebody else go first. */
  private async arrivalTurn(tenantId: string): Promise<number> {
    const key = `intake:turn:${tenantId}:${Math.floor(Date.now() / 60_000)}`;
    const redis = this.redis.getClient();
    const turn = await redis.incr(key);
    if (turn === 1) await redis.expire(key, 120);
    return turn;
  }

  /**
   * The message this one repeats word for word, or null. Buyers send the same order every week, so
   * only a recent one counts; after that the fingerprint belongs to the new message.
   */
  private async sameContentAs(tx: TenantTx, tenantId: string, fingerprint: string, messageId: string): Promise<string | null> {
    const claimed = await tx.$executeRaw`
      INSERT INTO public.message_fingerprints AS f (tenant_id, fingerprint, kind, message_id)
      VALUES (${tenantId}::uuid, ${fingerprint}, 'content', ${messageId}::uuid)
      ON CONFLICT (tenant_id, fingerprint) DO UPDATE SET message_id = excluded.message_id, created_at = now()
      WHERE f.created_at < now() - make_interval(hours => ${SAME_CONTENT_HOURS}::int)
    `;
    if (claimed > 0) return null;
    return (await tx.messageFingerprint.findFirst({ where: { fingerprint } }))?.message_id ?? messageId;
  }

  /** The job id is fixed per message, so asking twice queues one job. */
  private async enqueueClassify(params: {
    tenantId: string;
    messageId: string;
    requestId: string;
    relatedQuoteId?: string | null;
    presetCustomerId?: string | null;
  }): Promise<void> {
    await this.understandQueue.add(
      'understand.classify',
      {
        tenantId: params.tenantId,
        entityId: params.messageId,
        requestId: params.requestId,
        relatedQuoteId: params.relatedQuoteId ?? null,
        presetCustomerId: params.presetCustomerId ?? null,
      },
      await inTurn(this.tenancy, params.tenantId, `classify:${params.tenantId}:${params.messageId}`, { messageId: params.messageId }),
    );
  }

  /**
   * A message is only a duplicate of one that was, or will be, worked on. If the original never
   * produced a request, its job was lost after it was saved, so it is queued now.
   */
  private async resumeOriginal(tenantId: string, messageId: string, requestId: string): Promise<void> {
    const original = await this.tenancy.withTenant(tenantId, async (tx) => {
      const message = await tx.message.findUnique({ where: { id: messageId }, include: { rfqs: { select: { id: true } } } });
      if (!message || message.rfqs.length > 0) return null;
      return { relatedQuoteId: await this.findRelatedQuote(tx, message) };
    });
    if (original) await this.enqueueClassify({ tenantId, messageId, requestId, ...original });
  }

  /** Links a message to an earlier quote by its thread, or by a quote number it mentions (§11.4). */
  private async findRelatedQuote(
    tx: TenantTx,
    message: { in_reply_to: string | null; references_ids: string[]; subject: string | null; body_text: string },
  ): Promise<string | null> {
    const refIds = [message.in_reply_to, ...message.references_ids].filter((r): r is string => Boolean(r));
    if (refIds.length > 0) {
      const prevMsg = await tx.message.findFirst({
        where: { external_message_id: { in: refIds } },
        include: { rfqs: { select: { related_quote_id: true, id: true } } },
      });
      const prevRfq = prevMsg?.rfqs[0];
      if (prevRfq) {
        const linkedQuote = await tx.quotation.findFirst({ where: { rfq_id: prevRfq.id } });
        const quoteId = linkedQuote?.id ?? prevRfq.related_quote_id;
        if (quoteId) return quoteId;
      }
    }
    const mentioned = `${message.subject ?? ''} ${message.body_text}`.match(/\b(Q-\d{4}-\d{6})\b/)?.[1];
    if (!mentioned) return null;
    return (await tx.quotation.findFirst({ where: { quote_number: mentioned } }))?.id ?? null;
  }

  /** A rep who copies the intake address on their own reply is not the buyer answering. */
  private async isColleague(tx: TenantTx, sender: string): Promise<boolean> {
    const same = { equals: sender, mode: 'insensitive' as const };
    return Boolean(
      (await tx.user.findFirst({ where: { email: same }, select: { id: true } })) ??
        (await tx.mailbox.findFirst({ where: { display_address: same }, select: { id: true } })),
    );
  }

  /** Core MIME ingestion logic executed by the intake.receive BullMQ worker (§11.1, §11.3, §11.4). */
  async processRawMime(params: {
    tenantId: string;
    mailboxId: string;
    channel: string;
    rawKey: string;
    requestId: string;
    receivedAt?: Date;
  }): Promise<{ messageId: string; duplicate: boolean; autoReply: boolean }> {
    // A retry of this job after the message was saved: only the hand-over to the next stage is left.
    const saved = await this.tenancy.withTenant(params.tenantId, (tx) =>
      tx.message.findFirst({ where: { raw_key: params.rawKey }, include: { rfqs: true } }),
    );
    if (saved) {
      await this.resumeOriginal(params.tenantId, saved.id, params.requestId);
      const original = saved.rfqs.find((r) => r.failure_code === 'duplicate')?.duplicate_of_id;
      if (original) await this.resumeOriginal(params.tenantId, original, params.requestId);
      return {
        messageId: saved.id,
        duplicate: Boolean(original),
        autoReply: saved.rfqs.some((r) => r.failure_code === 'auto_reply'),
      };
    }

    const rawBuf = await this.storage.getObjectBuffer(params.rawKey);
    const parsed = await simpleParser(rawBuf, { skipHtmlToText: true });
    const { text, files } = await unfold(parsed);

    const orNull = (value: string | null | undefined) => (value ? storable(value) : null);
    const extMsgId = orNull(parsed.messageId);
    const inReplyTo = orNull(parsed.inReplyTo);
    const references = [parsed.references ?? []].flat().map(storable);
    const fromFirst = parsed.from?.value?.[0];
    const senderAddress = storable(fromFirst?.address || 'unknown@unknown.invalid').toLowerCase();
    const senderName = orNull(fromFirst?.name);
    const subject = orNull(parsed.subject);
    const bodyText = storable(text);
    // The date in an email is whatever the sender's computer thinks it is.
    const receivedAt = params.receivedAt ?? new Date();

    const toAddresses = (Array.isArray(parsed.to) ? parsed.to : parsed.to ? [parsed.to] : [])
      .flatMap((a) => a.value.map((v) => storable(v.address ?? '')))
      .filter(Boolean);
    const ccAddresses = (Array.isArray(parsed.cc) ? parsed.cc : parsed.cc ? [parsed.cc] : [])
      .flatMap((a) => a.value.map((v) => storable(v.address ?? '')))
      .filter(Boolean);

    const autoSub = String(parsed.headers.get('auto-submitted') ?? '').toLowerCase();
    const xAuto = String(parsed.headers.get('x-autoreply') ?? '').toLowerCase();
    // "auto-generated" is also what a purchasing system puts on the requests it sends. Only what a mail server
    // wrote about a message of ours is an answer nobody has to read.
    const isReport =
      /^(?:mailer-daemon|postmaster)@/i.test(senderAddress) || /multipart\/report/i.test(String((parsed.headers.get('content-type') as { value?: string } | undefined)?.value ?? ''));
    const isAutoReply =
      autoSub.startsWith('auto-replied') ||
      autoSub.startsWith('auto-notified') ||
      (autoSub !== '' && autoSub !== 'no' && isReport) ||
      xAuto === 'yes' ||
      parsed.headers.has('x-autorespond') ||
      /^\s*(?:automatic reply|auto(?:matic)?[- ]?(?:reply|response)|out of (?:the )?office)\b/i.test(subject ?? '');

    const msgId = crypto.randomUUID();
    const now = new Date();
    const yyyy = String(now.getUTCFullYear());
    const mm = String(now.getUTCMonth() + 1).padStart(2, '0');

    let bodyHtmlKey: string | null = null;
    if (typeof parsed.html === 'string' && parsed.html.trim().length > 0) {
      const cleanHtml = sanitiseEmailHtml(parsed.html);
      bodyHtmlKey = `html/${params.tenantId}/${yyyy}/${mm}/${msgId}.html`;
      await this.storage.putObject(bodyHtmlKey, cleanHtml, 'text/html; charset=utf-8');
    }

    const storedAttachments: Array<{
      id: string;
      filename: string;
      mimeType: string;
      sizeBytes: number;
      storageKey: string;
      sha256: string;
    }> = [];

    for (const att of files) {
      const attId = crypto.randomUUID();
      const sha = sha256Hex(att.content);
      const filename = storable(att.filename ?? 'attachment.bin');
      const key = `att/${params.tenantId}/${yyyy}/${mm}/${attId}-${keyName(filename)}`;
      await this.storage.putObject(key, att.content, att.contentType);
      storedAttachments.push({
        id: attId,
        filename,
        mimeType: att.contentType,
        sizeBytes: att.size,
        storageKey: key,
        sha256: sha,
      });
    }

    const idFp = extMsgId ? sha256Hex(`${params.tenantId}|${params.channel}|${extMsgId}`) : null;
    const contentFp = sha256Hex(
      `${params.tenantId}|${senderAddress}|${topicOf(subject)}|${inReplyTo ?? ''}|${cleanEmailBodyForFingerprint(bodyText)}|${storedAttachments
        .map((a) => a.sha256)
        .sort()
        .join(',')}`,
    );

    let duplicateOfMessageId: string | null = null;
    let relatedQuoteId: string | null = null;

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const mailbox = await tx.mailbox.findUnique({ where: { id: params.mailboxId } });
      if (mailbox) {
        const isForward =
          senderAddress === mailbox.display_address.toLowerCase() &&
          /^(?:-+\s*Forwarded message|Begin forwarded message:|From:\s)/im.test(bodyText);
        await tx.mailbox.update({
          where: { id: mailbox.id },
          data: {
            last_message_at: new Date(),
            ...(isForward ? { status: 'needs_redirect_fix' } : {}),
          },
        });
      }

      await tx.message.create({
        data: {
          id: msgId,
          tenant_id: params.tenantId,
          mailbox_id: params.mailboxId,
          channel: params.channel,
          external_message_id: extMsgId,
          in_reply_to: inReplyTo,
          references_ids: references,
          sender_address: senderAddress,
          sender_name: senderName,
          to_addresses: toAddresses,
          cc_addresses: ccAddresses,
          subject,
          body_text: bodyText,
          body_html_key: bodyHtmlKey,
          raw_key: params.rawKey,
          sender_check: senderCheck(parsed.headerLines),
          received_at: receivedAt,
        },
      });

      for (const att of storedAttachments) {
        await tx.attachment.create({
          data: {
            id: att.id,
            tenant_id: params.tenantId,
            message_id: msgId,
            filename: att.filename,
            mime_type: att.mimeType,
            size_bytes: BigInt(att.sizeBytes),
            storage_key: att.storageKey,
            sha256: att.sha256,
          },
        });
      }

      // Check both fingerprints atomically (§11.3)
      if (idFp) {
        const insId = await tx.$queryRaw<Array<{ fingerprint: string }>>`
          INSERT INTO public.message_fingerprints (tenant_id, fingerprint, kind, message_id)
          VALUES (${params.tenantId}::uuid, ${idFp}, 'id', ${msgId}::uuid)
          ON CONFLICT (tenant_id, fingerprint) DO NOTHING
          RETURNING fingerprint
        `;
        if (insId.length === 0) {
          const orig = await tx.messageFingerprint.findFirst({ where: { fingerprint: idFp } });
          duplicateOfMessageId = orig?.message_id ?? msgId;
        }
      }

      if (!duplicateOfMessageId) {
        duplicateOfMessageId = await this.sameContentAs(tx, params.tenantId, contentFp, msgId);
      }

      relatedQuoteId = await this.findRelatedQuote(tx, {
        in_reply_to: inReplyTo,
        references_ids: references,
        subject,
        body_text: bodyText,
      });

      // Any answer from the buyer stops the reminders (§19), whatever the message turns out to say.
      // Only from them: a stranger who writes a quote number must not be able to stop anything.
      const from = { sender_address: senderAddress, in_reply_to: inReplyTo, references_ids: references };
      if (relatedQuoteId && !duplicateOfMessageId && !isAutoReply && !(await this.isColleague(tx, senderAddress)) && (await knownToQuote(tx, relatedQuoteId, from))) {
        await this.followups.cancelAllForQuotation(tx, relatedQuoteId, BUYER_REPLIED);
      }

      if (duplicateOfMessageId) {
        await tx.rfq.create({
          data: {
            tenant_id: params.tenantId,
            message_id: msgId,
            intent: 'NEW_RFQ',
            status: 'closed',
            stage: 'intake.receive',
            failure_code: 'duplicate',
            duplicate_of_id: duplicateOfMessageId,
            related_quote_id: relatedQuoteId,
            received_at: receivedAt,
          },
        });
      } else if (isAutoReply) {
        await tx.rfq.create({
          data: {
            tenant_id: params.tenantId,
            message_id: msgId,
            intent: 'NOISE',
            status: 'closed',
            stage: 'intake.receive',
            failure_code: 'auto_reply',
            received_at: receivedAt,
          },
        });
      }
    });

    if (duplicateOfMessageId) {
      await this.resumeOriginal(params.tenantId, duplicateOfMessageId, params.requestId);
    } else if (!isAutoReply) {
      await this.enqueueClassify({ tenantId: params.tenantId, messageId: msgId, requestId: params.requestId, relatedQuoteId });
    }

    return { messageId: msgId, duplicate: Boolean(duplicateOfMessageId), autoReply: isAutoReply };
  }
}

