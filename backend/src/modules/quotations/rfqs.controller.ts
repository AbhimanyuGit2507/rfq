import { Body, Controller, Get, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { BLOCKING_CODES } from '@cd/pricing';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { RequeueService } from '../admin/requeue.service.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { assertVisible, isLimitedToOwn } from '../auth/request-visibility.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { QuotationsService } from './quotations.service.js';

const AssignSchema = z.object({ ownerUserId: z.string().uuid().nullable() });
const AssignManySchema = AssignSchema.extend({ ids: z.array(z.string().uuid()).min(1).max(100) });

/** Work can only be given to someone who can do it. */
async function assertCanOwn(tx: TenantTx, userId: string | null): Promise<void> {
  if (!userId) return;
  const user = await tx.user.findFirst({ where: { id: userId, status: 'active', role: { not: 'readonly' } } });
  if (!user) throw new AppError('VALIDATION_FAILED', 'That person cannot be given requests', HttpStatus.BAD_REQUEST);
}

@Controller('v1/rfqs')
export class RfqsController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    private readonly quotes: QuotationsService,
    private readonly requeue: RequeueService,
  ) {}

  @Get()
  async inbox(
    @CurrentSession() session: AuthenticatedSession,
    @Query('tab') tab = 'to_review',
    @Query('search') search = '',
    @Query('limit') limitRaw = '50',
    @Query('mine') mine = '',
  ) {
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 50));
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const repRestricted = await isLimitedToOwn(tx, session);

      // The queue a request is in depends on its quote, so the filter has to run in the database.
      // Filtering after LIMIT hid older open requests behind newer sent ones.
      const like = `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      const found = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT r.id
        FROM public.rfqs r
        JOIN public.messages m ON m.tenant_id = r.tenant_id AND m.id = r.message_id
        LEFT JOIN public.quotations q ON q.tenant_id = r.tenant_id AND q.rfq_id = r.id
        WHERE r.tenant_id = ${session.tenantId}::uuid
          AND (${!repRestricted} OR r.owner_user_id IS NULL OR r.owner_user_id = ${session.userId}::uuid)
          AND (${mine !== 'true'} OR r.owner_user_id = ${session.userId}::uuid)
          AND (${search === ''} OR m.subject ILIKE ${like} OR m.sender_address ILIKE ${like} OR q.quote_number ILIKE ${like})
          AND CASE ${tab}::text
            WHEN 'to_review' THEN r.status NOT IN ('failed', 'closed', 'needs_buyer')
              AND coalesce(q.status, 'draft') IN ('draft', 'in_review', 'approved')
            WHEN 'awaiting_approval' THEN q.status = 'awaiting_approval'
            WHEN 'sent' THEN q.status = 'sent'
            WHEN 'needs_buyer' THEN r.status = 'needs_buyer'
            WHEN 'failed' THEN r.status = 'failed'
            WHEN 'duplicates' THEN r.status = 'closed' AND r.failure_code = 'duplicate'
            ELSE true
          END
        ORDER BY r.received_at DESC
        LIMIT ${limit}
      `;
      const rfqs = await tx.rfq.findMany({
        where: { id: { in: found.map((f) => f.id) } },
        include: {
          message: {
            select: {
              subject: true,
              sender_address: true,
              sender_name: true,
              channel: true,
            },
          },
          lines: { select: { id: true } },
        },
        orderBy: { received_at: 'desc' },
      });

      const rfqIds = rfqs.map((r) => r.id);
      const quoteRows = rfqIds.length
        ? await tx.quotation.findMany({
            where: { rfq_id: { in: rfqIds } },
            include: {
              versions: {
                orderBy: { version: 'desc' },
                take: 1,
                include: { exceptions: { select: { severity: true, code: true, line_id: true, message: true } } },
              },
            },
          })
        : [];
      const quoteByRfq = new Map(quoteRows.map((q) => [q.rfq_id, q]));

      const custIds = rfqs.map((r) => r.customer_id).filter((id): id is string => Boolean(id));
      const custRows = custIds.length
        ? await tx.customer.findMany({ where: { id: { in: custIds } }, select: { id: true, name: true } })
        : [];
      const custMap = new Map(custRows.map((c) => [c.id, c.name]));
      const ownerIds = rfqs.map((r) => r.owner_user_id).filter((id): id is string => Boolean(id));
      const owners = ownerIds.length
        ? await tx.user.findMany({ where: { id: { in: ownerIds } }, select: { id: true, name: true } })
        : [];
      const ownerMap = new Map(owners.map((u) => [u.id, u.name]));

      const aboutIds = rfqs.map((r) => r.related_quote_id).filter((id): id is string => Boolean(id));
      const aboutRows = aboutIds.length
        ? await tx.quotation.findMany({ where: { id: { in: aboutIds } }, select: { id: true, quote_number: true } })
        : [];
      const aboutMap = new Map(aboutRows.map((a) => [a.id, a.quote_number]));

      const enriched = rfqs
        .map((r) => {
          const q = quoteByRfq.get(r.id);
          const v = q?.versions[0];
          const criticalCount = v?.exceptions.filter((e) => e.severity === 'critical').length ?? 0;
          const warningCount = v?.exceptions.filter((e) => e.severity === 'warning').length ?? 0;
          return {
            id: r.id,
            receivedAt: r.received_at,
            customerId: r.customer_id,
            customerName: r.customer_id ? custMap.get(r.customer_id) ?? null : null,
            subject: r.message.subject,
            senderAddress: r.message.sender_address,
            channel: r.message.channel,
            intent: r.intent,
            status: r.status,
            failureCode: r.failure_code,
            ownerUserId: r.owner_user_id,
            ownerName: r.owner_user_id ? ownerMap.get(r.owner_user_id) ?? null : null,
            lineCount: r.lines.length,
            quotationId: q?.id ?? null,
            quoteNumber: q?.quote_number ?? null,
            quoteStatus: q?.status ?? null,
            aboutQuote: r.related_quote_id ? aboutMap.get(r.related_quote_id) ?? null : null,
            /** Changes the buyer asked for on that quote. null when the email is not such an answer. */
            changeCount: (r.header as { changes?: unknown[] }).changes?.length ?? null,
            version: v?.version ?? 1,
            rowVersion: v?.row_version ?? 1,
            blendedMargin: v?.blended_margin ? v.blended_margin.toString() : null,
            total: v?.total ? v.total.toString() : null,
            criticalCount,
            reasons: v?.exceptions.filter((e) => e.severity === 'critical').map((e) => e.message) ?? [],
            /** Lines that cannot go out until someone settles them. */
            openLineCount: new Set(
              v?.exceptions.filter((e) => e.line_id && BLOCKING_CODES.has(e.code) && e.severity === 'critical').map((e) => e.line_id),
            ).size,
            warningCount,
          };
        });

      return { items: enriched };
    });
  }

  @Get(':id')
  async detail(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    const res = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({
        where: { id },
        include: {
          message: { include: { attachments: true } },
          lines: { orderBy: { line_no: 'asc' } },
          stage_runs: { orderBy: { started_at: 'asc' } },
        },
      });
      if (!rfq) throw new AppError('NOT_FOUND', 'RFQ not found', HttpStatus.NOT_FOUND);
      const q = await tx.quotation.findFirst({ where: { rfq_id: id } });
      const customer = rfq.customer_id
        ? await tx.customer.findUnique({ where: { id: rfq.customer_id }, select: { name: true } })
        : null;
      const about = rfq.related_quote_id
        ? await tx.quotation.findUnique({ where: { id: rfq.related_quote_id }, select: { id: true, quote_number: true, rfq_id: true } })
        : null;
      return { rfq, about, quotationId: q?.id ?? null, customerName: customer?.name ?? null };
    });

    let bodyHtml: string | null = null;
    if (res.rfq.message.body_html_key) {
      try {
        const buf = await this.storage.getObjectBuffer(res.rfq.message.body_html_key);
        bodyHtml = buf.toString('utf8');
      } catch {
        bodyHtml = null;
      }
    }

    const quoteBundle = res.quotationId
      ? await this.quotes.getFullQuote(session.tenantId, res.quotationId)
      : null;

    return {
      rfq: {
        ...res.rfq,
        message: {
          ...res.rfq.message,
          bodyHtml,
          attachments: res.rfq.message.attachments.map((a) => ({
            ...a,
            size_bytes: a.size_bytes.toString(),
          })),
        },
      },
      quote: quoteBundle,
      customerName: res.customerName,
      /** The earlier quote this email answers. */
      about: res.about && { quotationId: res.about.id, quoteNumber: res.about.quote_number, rfqId: res.about.rfq_id },
      failureReason:
        res.rfq.status === 'failed'
          ? ((res.rfq.stage_runs.findLast((r) => r.status === 'failed')?.error as { reason?: string } | null)?.reason ?? null)
          : null,
    };
  }

  @Get(':id/source/:attachmentId')
  async getSourceUrl(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') rfqId: string,
    @Param('attachmentId') attachmentId: string,
  ) {
    const att = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({ where: { id: rfqId } });
      if (!rfq) throw new AppError('NOT_FOUND', 'RFQ not found', HttpStatus.NOT_FOUND);
      const found = await tx.attachment.findFirst({
        where: { id: attachmentId, message_id: rfq.message_id },
      });
      if (!found) throw new AppError('NOT_FOUND', 'Attachment not found', HttpStatus.NOT_FOUND);
      return found;
    });

    const url = await this.storage.getPresignedGetUrl(att.storage_key, 900);
    return { url, filename: att.filename, mimeType: att.mime_type, kind: att.kind };
  }

  @Post(':id/assign')
  @RequirePermission('quote:edit')
  async assign(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(AssignSchema)) body: z.infer<typeof AssignSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      await assertCanOwn(tx, body.ownerUserId);
      await tx.rfq.update({ where: { id }, data: { owner_user_id: body.ownerUserId } });
      await tx.quotation.updateMany({ where: { rfq_id: id }, data: { owner_user_id: body.ownerUserId } });
      return { ok: true };
    });
  }

  @Post('assign')
  @RequirePermission('quote:edit')
  async assignMany(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(AssignManySchema)) body: z.infer<typeof AssignManySchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      await assertCanOwn(tx, body.ownerUserId);
      // A rep limited to their own work cannot move a colleague's by naming its id.
      for (const id of body.ids) await assertVisible(tx, session, 'rfq', id);
      await tx.rfq.updateMany({ where: { id: { in: body.ids } }, data: { owner_user_id: body.ownerUserId } });
      await tx.quotation.updateMany({ where: { rfq_id: { in: body.ids } }, data: { owner_user_id: body.ownerUserId } });
      return { count: body.ids.length };
    });
  }

  @Post(':id/close')
  @RequirePermission('quote:edit')
  async close(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return tx.rfq.update({ where: { id }, data: { status: 'closed' } });
    });
  }

  /** Reads a request again after it failed, or opens one that was put away as a copy. */
  @Post(':id/retry')
  @RequirePermission('quote:edit')
  async retry(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    await this.requeue.retry(session, id);
    return { ok: true };
  }

  /** Puts what the buyer asked for in their answer into the quote they answered. */
  @Post(':id/apply-changes')
  @RequirePermission('quote:edit')
  async applyChanges(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.quotes.applyBuyerChanges(session.tenantId, id, session.userId);
  }

  /** The buyer answered a quote, but the rep wants a quote of its own for it. */
  @Post(':id/quote-separately')
  @RequirePermission('quote:edit')
  async quoteSeparately(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const rfq = await tx.rfq.findUnique({ where: { id } });
      const { changes, unclear: _, ...header } = (rfq?.header ?? {}) as Record<string, unknown>;
      if (rfq?.status !== 'needs_attention' || !changes) {
        throw new AppError('INVALID_TRANSITION', 'This email is not waiting as an answer to a quote', HttpStatus.CONFLICT);
      }
      await tx.rfq.update({ where: { id }, data: { header: { ...header, separate: true } as object } });
    });
    await this.requeue.replay(session, id, 'understand.extract');
    return { ok: true };
  }

  @Post(':id/clarify')
  @RequirePermission('quote:edit')
  async clarify(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.quotes.draftClarification(session.tenantId, id, session.userId);
  }
}

