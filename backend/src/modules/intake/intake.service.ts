import crypto from 'node:crypto';
import { InjectQueue } from '@nestjs/bullmq';
import { HttpStatus, Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { simpleParser } from 'mailparser';
import sanitizeHtml from 'sanitize-html';
import { sha256Hex } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { PlatformService } from '../platform/platform.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { DEFAULT_JOB_OPTS, QUEUES } from '../understanding/pipeline.constants.js';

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

@Injectable()
export class IntakeService {
  constructor(
    private readonly platform: PlatformService,
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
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
      { ...DEFAULT_JOB_OPTS, jobId },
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
        if (f.sizeBytes > 40 * 1024 * 1024) {
          throw new AppError('VALIDATION_FAILED', `File ${f.filename} exceeds 40 MB limit`, HttpStatus.BAD_REQUEST);
        }
        const attachmentId = crypto.randomUUID();
        const safeName = f.filename.replace(/[^a-zA-Z0-9._-]/g, '_');
        const storageKey = `att/${params.tenantId}/${yyyy}/${mm}/${attachmentId}-${safeName}`;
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
    // Ensure an 'upload' mailbox exists for tenant
    const msgId = crypto.randomUUID();
    const rawKey = `raw/${params.tenantId}/upload/${msgId}.json`;
    await this.storage.putObject(rawKey, JSON.stringify({ uploadId: params.uploadId }), 'application/json');

    const fileHashes: string[] = [];
    for (const f of params.files) {
      const buf = await this.storage.getObjectBuffer(f.storageKey);
      fileHashes.push(sha256Hex(buf));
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
          external_message_id: `upload:${params.uploadId}`,
          sender_address: params.userEmail,
          sender_name: params.userName,
          subject: params.subject ?? (params.files[0]?.filename ? `Upload: ${params.files[0].filename}` : 'Manual Upload'),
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
            size_bytes: BigInt(f.sizeBytes),
            storage_key: f.storageKey,
            sha256: fileHashes[i]!,
          },
        });
      }

      const inserted = await tx.$queryRaw<Array<{ fingerprint: string }>>`
        INSERT INTO public.message_fingerprints (tenant_id, fingerprint, kind, message_id)
        VALUES (${params.tenantId}::uuid, ${contentFp}, 'content', ${msgId}::uuid)
        ON CONFLICT (tenant_id, fingerprint) DO NOTHING
        RETURNING fingerprint
      `;
      if (inserted.length === 0) {
        const orig = await tx.messageFingerprint.findFirst({ where: { fingerprint: contentFp } });
        duplicateOfMessageId = orig?.message_id ?? null;
      }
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
      return { messageId: msgId, rfqIds: [rfqId] };
    }

    await this.understandQueue.add(
      'understand.classify',
      {
        tenantId: params.tenantId,
        entityId: msgId,
        requestId: params.requestId,
        presetCustomerId: params.customerId ?? null,
      },
      { ...DEFAULT_JOB_OPTS, jobId: `classify:${params.tenantId}:${msgId}` },
    );

    return { messageId: msgId, rfqIds: [] };
  }

  /** Core MIME ingestion logic executed by the intake.receive BullMQ worker (§11.1, §11.3, §11.4). */
  async processRawMime(params: {
    tenantId: string;
    mailboxId: string;
    channel: string;
    rawKey: string;
    requestId: string;
  }): Promise<{ messageId: string; duplicate: boolean; autoReply: boolean }> {
    const rawBuf = await this.storage.getObjectBuffer(params.rawKey);
    const parsed = await simpleParser(rawBuf);

    const extMsgId = parsed.messageId ?? null;
    const inReplyTo = parsed.inReplyTo ?? null;
    const references = Array.isArray(parsed.references)
      ? parsed.references
      : parsed.references
        ? [parsed.references]
        : [];
    const fromFirst = parsed.from?.value?.[0];
    const senderAddress = (fromFirst?.address ?? 'unknown@unknown.invalid').toLowerCase();
    const senderName = fromFirst?.name ?? null;
    const subject = parsed.subject ?? null;
    const bodyText = parsed.text ?? '';
    const receivedAt = parsed.date ?? new Date();

    const toAddresses = (Array.isArray(parsed.to) ? parsed.to : parsed.to ? [parsed.to] : [])
      .flatMap((a) => a.value.map((v) => v.address ?? ''))
      .filter(Boolean);
    const ccAddresses = (Array.isArray(parsed.cc) ? parsed.cc : parsed.cc ? [parsed.cc] : [])
      .flatMap((a) => a.value.map((v) => v.address ?? ''))
      .filter(Boolean);

    const autoSub = String(parsed.headers.get('auto-submitted') ?? '').toLowerCase();
    const xAuto = String(parsed.headers.get('x-autoreply') ?? '').toLowerCase();
    const isAutoReply = (autoSub !== '' && autoSub !== 'no') || xAuto === 'yes';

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

    for (const att of parsed.attachments) {
      const attId = crypto.randomUUID();
      const sha = sha256Hex(att.content);
      const safeName = (att.filename ?? 'attachment.bin').replace(/[^a-zA-Z0-9._-]/g, '_');
      const key = `att/${params.tenantId}/${yyyy}/${mm}/${attId}-${safeName}`;
      await this.storage.putObject(key, att.content, att.contentType);
      storedAttachments.push({
        id: attId,
        filename: att.filename ?? 'attachment.bin',
        mimeType: att.contentType,
        sizeBytes: att.size,
        storageKey: key,
        sha256: sha,
      });
    }

    const idFp = extMsgId ? sha256Hex(`${params.tenantId}|${params.channel}|${extMsgId}`) : null;
    const contentFp = sha256Hex(
      `${params.tenantId}|${senderAddress}|${cleanEmailBodyForFingerprint(bodyText)}|${storedAttachments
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
        const insContent = await tx.$queryRaw<Array<{ fingerprint: string }>>`
          INSERT INTO public.message_fingerprints (tenant_id, fingerprint, kind, message_id)
          VALUES (${params.tenantId}::uuid, ${contentFp}, 'content', ${msgId}::uuid)
          ON CONFLICT (tenant_id, fingerprint) DO NOTHING
          RETURNING fingerprint
        `;
        if (insContent.length === 0) {
          const orig = await tx.messageFingerprint.findFirst({ where: { fingerprint: contentFp } });
          duplicateOfMessageId = orig?.message_id ?? msgId;
        }
      }

      // Thread linking (§11.4)
      const refIds = [inReplyTo, ...references].filter((r): r is string => Boolean(r));
      if (refIds.length > 0) {
        const prevMsg = await tx.message.findFirst({
          where: { external_message_id: { in: refIds } },
          include: { rfqs: { select: { related_quote_id: true, id: true } } },
        });
        const prevRfqId = prevMsg?.rfqs[0]?.id;
        if (prevRfqId) {
          const linkedQuote = await tx.quotation.findFirst({ where: { rfq_id: prevRfqId } });
          relatedQuoteId = linkedQuote?.id ?? prevMsg?.rfqs[0]?.related_quote_id ?? null;
        }
      }
      if (!relatedQuoteId) {
        const qMatch = `${subject ?? ''} ${bodyText}`.match(/\b(Q-\d{4}-\d{6})\b/);
        if (qMatch?.[1]) {
          const q = await tx.quotation.findFirst({ where: { quote_number: qMatch[1] } });
          relatedQuoteId = q?.id ?? null;
        }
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

    if (!duplicateOfMessageId && !isAutoReply) {
      await this.understandQueue.add(
        'understand.classify',
        {
          tenantId: params.tenantId,
          entityId: msgId,
          requestId: params.requestId,
          relatedQuoteId,
        },
        { ...DEFAULT_JOB_OPTS, jobId: `classify:${params.tenantId}:${msgId}` },
      );
    }

    return { messageId: msgId, duplicate: Boolean(duplicateOfMessageId), autoReply: isAutoReply };
  }
}

