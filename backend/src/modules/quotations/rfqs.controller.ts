import { Body, Controller, Get, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { QuotationsService } from './quotations.service.js';

const AssignSchema = z.object({ ownerUserId: z.string().uuid().nullable() });

@Controller('v1/rfqs')
export class RfqsController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    private readonly quotes: QuotationsService,
  ) {}

  @Get()
  async inbox(
    @CurrentSession() session: AuthenticatedSession,
    @Query('tab') tab = 'to_review',
    @Query('search') search = '',
    @Query('limit') limitRaw = '50',
  ) {
    const limit = Math.min(100, Math.max(1, Number(limitRaw) || 50));
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: session.tenantId } });
      const repRestricted = session.role === 'rep' && !(settings?.rep_view_all ?? false);

      const rfqs = await tx.rfq.findMany({
        where: {
          ...(repRestricted ? { OR: [{ owner_user_id: session.userId }, { owner_user_id: null }] } : {}),
          ...(tab === 'failed' ? { status: 'failed' } : {}),
          ...(tab === 'needs_buyer' ? { status: 'needs_buyer' } : {}),
          ...(tab === 'duplicates' ? { status: 'closed', failure_code: 'duplicate' } : {}),
          ...(search
            ? {
                message: {
                  OR: [
                    { subject: { contains: search, mode: 'insensitive' } },
                    { sender_address: { contains: search, mode: 'insensitive' } },
                  ],
                },
              }
            : {}),
        },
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
        take: limit,
      });

      const rfqIds = rfqs.map((r) => r.id);
      const quoteRows = rfqIds.length
        ? await tx.quotation.findMany({
            where: { rfq_id: { in: rfqIds } },
            include: {
              versions: {
                orderBy: { version: 'desc' },
                take: 1,
                include: { exceptions: { select: { severity: true } } },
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
            lineCount: r.lines.length,
            quotationId: q?.id ?? null,
            quoteNumber: q?.quote_number ?? null,
            quoteStatus: q?.status ?? null,
            rowVersion: v?.row_version ?? 1,
            blendedMargin: v?.blended_margin ? v.blended_margin.toString() : null,
            total: v?.total ? v.total.toString() : null,
            criticalCount,
            warningCount,
          };
        })
        .filter((item) => {
          if (tab === 'to_review') {
            return (
              item.status !== 'failed' &&
              item.status !== 'closed' &&
              item.status !== 'needs_buyer' &&
              item.quoteStatus !== 'awaiting_approval' &&
              item.quoteStatus !== 'sent'
            );
          }
          if (tab === 'awaiting_approval') return item.quoteStatus === 'awaiting_approval';
          if (tab === 'sent') return item.quoteStatus === 'sent';
          return true;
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
      return { rfq, quotationId: q?.id ?? null };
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
      await tx.rfq.update({ where: { id }, data: { owner_user_id: body.ownerUserId } });
      await tx.quotation.updateMany({ where: { rfq_id: id }, data: { owner_user_id: body.ownerUserId } });
      return { ok: true };
    });
  }

  @Post(':id/close')
  @RequirePermission('quote:edit')
  async close(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return tx.rfq.update({ where: { id }, data: { status: 'closed' } });
    });
  }

  @Post(':id/clarify')
  @RequirePermission('quote:edit')
  async clarify(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.quotes.draftClarification(session.tenantId, id, session.userId);
  }
}

