import { Body, Controller, Delete, Get, HttpStatus, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { sha256Hex } from '../../common/crypto.js';
import { lastDayOver, mintBuyerLink } from './buyer-link.js';
import { differsFromRequest } from './line-words.js';
import { QuotationsService } from './quotations.service.js';
import { newWords } from './new-words.js';
import { createAcceptanceOrder } from '../orders/acceptance.js';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AuditService } from '../audit/audit.service.js';
import { EventsGateway } from '../events/events.gateway.js';
import { CurrentSession, Public, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { BUYER_REPLIED, FollowupsService } from '../followups/followups.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

const RespondSchema = z
  .object({
    action: z.enum(['accept', 'comment']),
    buyerName: z.string().trim().min(1).max(200).optional(),
    /** What QuickBooks has room for. */
    poNumber: z.string().trim().max(25, 'A PO number can be 25 characters at most').optional(),
    note: z.string().trim().max(2000).optional(),
  })
  .refine((b) => b.action !== 'accept' || b.buyerName, {
    message: 'Enter your name to accept the quote',
    path: ['buyerName'],
  })
  .refine((b) => b.action !== 'comment' || b.note, {
    message: 'Write your question first',
    path: ['note'],
  });

/** More than this on one link is someone filling the database, not a conversation. */
const MAX_RESPONSES_PER_LINK = 30;

/** A link shows one version. Once that version is revised its prices are no longer on offer. */
function assertCurrent(linkVersion: number, currentVersion: number): void {
  if (linkVersion !== currentVersion) {
    throw new AppError('INVALID_TRANSITION', 'This quote has been revised. Ask your supplier for the new link.', HttpStatus.CONFLICT);
  }
}

/** A withdrawn link is marked as expired. The time it would have lasted stays on it. */
function assertOpen(status: string): void {
  if (status === 'expired') {
    throw new AppError('NOT_FOUND', 'This link is no longer open. Ask your supplier for a new one.', HttpStatus.NOT_FOUND);
  }
}

@Controller('v1')
export class BuyerLinksController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly followups: FollowupsService,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
    private readonly quotes: QuotationsService,
  ) {}

  @Post('quotes/:id/buyer-link')
  @RequirePermission('quote:send')
  async createBuyerLink(@CurrentSession() session: AuthenticatedSession, @Param('id') quotationId: string) {
    const link = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      if (q.status !== 'approved' && q.status !== 'sent') {
        throw new AppError('INVALID_TRANSITION', 'Approve or send quotation before creating buyer link', HttpStatus.CONFLICT);
      }
      const made = await mintBuyerLink(tx, session.tenantId, q.id, q.current_version);
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'quote.buyer_link_created',
        entity: 'buyer_quote_link',
        entityId: made.id,
      });
      return made;
    });

    await this.platform.getPrismaClient().$executeRaw`
      SELECT platform.register_buyer_link(${sha256Hex(link.token)}, ${session.tenantId}::uuid, ${link.id}::uuid, ${link.expiresAt})
    `;

    return { token: link.token, linkId: link.id, expiresAt: link.expiresAt };
  }

  /** Until when a buyer can still accept this quote through a link that was sent out. */
  @Get('quotes/:id/buyer-link')
  async openBuyerLink(@CurrentSession() session: AuthenticatedSession, @Param('id') quotationId: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({
        where: { id: quotationId },
        select: { current_version: true, outcome: true, versions: { select: { version: true, header: true } } },
      });
      const link = await tx.buyerQuoteLink.findFirst({
        where: {
          quotation_id: quotationId,
          version: q?.current_version,
          status: { in: ['active', 'commented'] },
          expires_at: { gt: new Date() },
        },
        orderBy: { expires_at: 'desc' },
      });
      const { validUntil } = (q?.versions.find((v) => v.version === q.current_version)?.header ?? {}) as { validUntil?: string | null };
      if (!link || q?.outcome === 'lost' || lastDayOver(validUntil)) return { openUntil: null };
      const goodUntil = validUntil ? new Date(`${validUntil}T12:00:00Z`) : link.expires_at;
      return { openUntil: goodUntil < link.expires_at ? goodUntil : link.expires_at };
    });
  }

  /** Withdraws every link to this quote that has not been accepted, also those already emailed. */
  @Delete('quotes/:id/buyer-link')
  @RequirePermission('quote:send')
  async withdrawBuyerLinks(@CurrentSession() session: AuthenticatedSession, @Param('id') quotationId: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      // The same lock an acceptance takes, so one of the two is first.
      await tx.$queryRaw`SELECT 1 FROM public.quotations WHERE id = ${quotationId}::uuid FOR UPDATE`;
      const { count } = await tx.buyerQuoteLink.updateMany({
        where: { quotation_id: quotationId, status: { in: ['active', 'commented'] } },
        data: { status: 'expired' },
      });
      if (count > 0) {
        await this.audit.log(tx, {
          tenantId: session.tenantId,
          actorType: 'user',
          actorId: session.userId,
          action: 'quote.buyer_link_withdrawn',
          entity: 'quotation',
          entityId: quotationId,
        });
      }
      return { withdrawn: count };
    });
  }

  @Public()
  @Get('buyer-links/:token')
  async viewBuyerLink(@Param('token') token: string) {
    const tokenHash = sha256Hex(token);
    const routes = await this.platform.getPrismaClient().$queryRaw<
      Array<{ tenant_id: string; link_id: string }>
    >`SELECT tenant_id, link_id FROM platform.resolve_buyer_link(${tokenHash})`;
    const route = routes[0];
    if (!route) throw new AppError('NOT_FOUND', 'Buyer quote link invalid or expired', HttpStatus.NOT_FOUND);

    return this.tenancy.withTenant(route.tenant_id, async (tx) => {
      const link = await tx.buyerQuoteLink.findUnique({ where: { id: route.link_id } });
      if (!link) throw new AppError('NOT_FOUND', 'Link not found', HttpStatus.NOT_FOUND);
      assertOpen(link.status);
      const q = await tx.quotation.findUnique({ where: { id: link.quotation_id } });
      const v = await tx.quoteVersion.findUnique({
        where: {
          tenant_id_quotation_id_version: {
            tenant_id: route.tenant_id,
            quotation_id: link.quotation_id,
            version: link.version,
          },
        },
        include: { lines: { orderBy: { line_no: 'asc' } } },
      });
      if (!q || !v) throw new AppError('NOT_FOUND', 'Quote not found', HttpStatus.NOT_FOUND);
      assertCurrent(link.version, q.current_version);

      const settings = await tx.tenantSettings.findUnique({
        where: { tenant_id: route.tenant_id },
      });
      const branding = (settings?.branding ?? {}) as Record<string, string | undefined>;
      const rfq = q.rfq_id ? await tx.rfq.findUnique({ where: { id: q.rfq_id }, select: { owner_user_id: true } }) : null;
      // With no owner, the contact is whoever finished the quote.
      const repId = q.owner_user_id ?? rfq?.owner_user_id ?? v.submitted_by;
      const rep = repId ? await tx.user.findUnique({ where: { id: repId }, select: { name: true, email: true } }) : null;
      const tenantRow = await tx.$queryRaw<Array<{ name: string }>>`
        SELECT name FROM platform.tenants WHERE id = ${route.tenant_id}::uuid
      `;
      const hdr = (v.header ?? {}) as Record<string, string | null>;
      // Never expose internal costs or margins to buyers (§22 / M18)
      return {
        linkStatus: link.status,
        expiresAt: link.expires_at,
        quoteNumber: q.quote_number,
        version: v.version,
        seller: {
          name: branding.companyName || tenantRow[0]?.name || 'Your supplier',
          address: branding.address ?? null,
          phone: branding.phone ?? null,
          email: branding.email ?? null,
          logo: branding.logoDataUrl ?? null,
          footerNote: branding.footerNote ?? null,
          termsText: branding.termsText ?? null,
          repName: rep?.name ?? null,
          repEmail: rep?.email ?? null,
        },
        header: {
          customerName: hdr.customerName ?? null,
          contactName: hdr.contactName ?? null,
          shipTo: hdr.shipTo ?? null,
          terms: hdr.terms ?? null,
          validUntil: hdr.validUntil ?? null,
          buyerReference: hdr.buyerReference ?? null,
          notes: hdr.notes ?? null,
        },
        currency: hdr.currency ?? settings?.currency ?? 'USD',
        subtotal: v.subtotal?.toString(),
        freightAmount: v.freight_amount?.toString(),
        total: v.total?.toString(),
        lines: v.lines.map((l) => ({
          lineNo: l.line_no,
          sku: l.sku_snapshot,
          description: l.description_snapshot,
          qty: l.qty.toString(),
          uom: l.uom,
          unitPrice: l.unit_price.toString(),
          extendedPrice: l.extended_price.toString(),
          leadTimeDays: l.lead_time_days,
          note: l.note,
          differs: differsFromRequest(l),
        })),
      };
    });
  }

  @Public()
  @Post('buyer-links/:token/respond')
  async respondBuyerLink(@Param('token') token: string, @Body(new ZodValidationPipe(RespondSchema)) body: z.infer<typeof RespondSchema>) {
    const tokenHash = sha256Hex(token);
    const routes = await this.platform.getPrismaClient().$queryRaw<
      Array<{ tenant_id: string; link_id: string }>
    >`SELECT tenant_id, link_id FROM platform.resolve_buyer_link(${tokenHash})`;
    const route = routes[0];
    if (!route) throw new AppError('NOT_FOUND', 'Buyer quote link invalid or expired', HttpStatus.NOT_FOUND);

    const note = [body.poNumber && `PO ${body.poNumber}`, body.note].filter(Boolean).join('\n') || null;
    const result = await this.tenancy.withTenant(route.tenant_id, async (tx) => {
      const link = await tx.buyerQuoteLink.findUnique({ where: { id: route.link_id } });
      if (!link) throw new AppError('NOT_FOUND', 'Link not found', HttpStatus.NOT_FOUND);
      if (link.expires_at.getTime() < Date.now()) {
        throw new AppError('NOT_FOUND', 'Buyer quote link expired', HttpStatus.NOT_FOUND);
      }
      // Locked so that a revision, a withdrawal or a second press of the button waits for this one.
      const [q] = await tx.$queryRaw<
        Array<{
          current_version: number;
          quote_number: string;
          owner_user_id: string | null;
          rfq_id: string | null;
          outcome: string | null;
          status: string;
        }>
      >`
        SELECT status, current_version, quote_number, owner_user_id, rfq_id, outcome FROM public.quotations
        WHERE id = ${link.quotation_id}::uuid FOR UPDATE`;
      if (!q) throw new AppError('NOT_FOUND', 'Quote not found', HttpStatus.NOT_FOUND);
      const { status } = await tx.buyerQuoteLink.findUniqueOrThrow({
        where: { id: link.id },
        select: { status: true },
      });
      assertOpen(status);
      if (status === 'accepted') {
        throw new AppError('INVALID_TRANSITION', 'Quote link has already been accepted', HttpStatus.CONFLICT);
      }
      assertCurrent(link.version, q.current_version);
      if (body.action === 'accept' && q.outcome === 'lost') {
        throw new AppError('INVALID_TRANSITION', 'This quote has been closed. Ask your supplier for an updated one.', HttpStatus.CONFLICT);
      }
      const version = await tx.quoteVersion.findUnique({
        where: {
          tenant_id_quotation_id_version: {
            tenant_id: route.tenant_id,
            quotation_id: link.quotation_id,
            version: link.version,
          },
        },
        select: { header: true, submitted_by: true },
      });
      const validUntil = ((version?.header ?? {}) as Record<string, string | null>).validUntil;
      if (body.action === 'accept' && lastDayOver(validUntil)) {
        throw new AppError('INVALID_TRANSITION', 'These prices have expired. Ask your supplier for an updated quote.', HttpStatus.CONFLICT);
      }
      if ((await tx.buyerResponse.count({ where: { link_id: link.id } })) >= MAX_RESPONSES_PER_LINK) {
        throw new AppError('RATE_LIMITED', 'Please reply to your sales rep by email.', HttpStatus.TOO_MANY_REQUESTS);
      }

      const nextStatus = body.action === 'accept' ? 'accepted' : 'commented';
      const updated = await tx.buyerQuoteLink.update({
        where: { id: link.id },
        data: {
          status: nextStatus,
          buyer_name: body.buyerName ?? null,
          buyer_note: note,
          responded_at: new Date(),
        },
      });
      await tx.buyerResponse.create({
        data: {
          tenant_id: route.tenant_id,
          quotation_id: link.quotation_id,
          link_id: link.id,
          version: link.version,
          action: body.action,
          buyer_name: body.buyerName ?? null,
          note,
        },
      });
      // An answer is proof that the link was sent, also when nobody said so.
      if (q.status === 'approved') await this.quotes.sentInTx(tx, route.tenant_id, { id: link.quotation_id, current_version: q.current_version }, null);
      if (body.action === 'accept') {
        await tx.quotation.update({ where: { id: link.quotation_id }, data: { outcome: 'won', outcome_at: new Date() } });
        await this.followups.cancelAllForQuotation(tx, link.quotation_id, 'buyer_accepted_link');
        await createAcceptanceOrder(tx, route.tenant_id, link.quotation_id, link.version, { buyerName: body.buyerName ?? null, poNumber: body.poNumber || null });
      } else {
        // No "just following up" while a question is waiting for an answer.
        await this.followups.cancelAllForQuotation(tx, link.quotation_id, BUYER_REPLIED);
      }
      const rfq = q.rfq_id ? await tx.rfq.findUnique({ where: { id: q.rfq_id }, select: { owner_user_id: true } }) : null;
      // Told to whoever owns the quote; with no owner, to everyone who can see unassigned work.
      await tx.notification.create({
        data: {
          tenant_id: route.tenant_id,
          user_id: q.owner_user_id ?? rfq?.owner_user_id ?? version?.submitted_by ?? null,
          kind: body.action === 'accept' ? 'buyer.accepted' : 'buyer.question',
          payload: {
            quotationId: link.quotation_id,
            quoteNumber: q.quote_number,
            buyerName: body.buyerName ?? null,
            note: note?.slice(0, 280) ?? null,
          },
        },
      });
      await this.audit.log(tx, {
        tenantId: route.tenant_id,
        actorType: 'system',
        action: `quote.buyer_link_${nextStatus}`,
        entity: 'buyer_quote_link',
        entityId: link.id,
        after: body,
      });
      return { response: updated, quotationId: link.quotation_id };
    });

    this.events.emitToTenant(route.tenant_id, 'buyer.replied', { id: result.quotationId });
    return { status: result.response.status, respondedAt: result.response.responded_at };
  }

  @Get('quotes/:id/buyer-responses')
  async listResponses(@CurrentSession() session: AuthenticatedSession, @Param('id') quotationId: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const items = await tx.buyerResponse.findMany({
        where: { quotation_id: quotationId },
        orderBy: { created_at: 'desc' },
        take: 50,
      });
      const emails = await tx.rfq.findMany({
        where: {
          related_quote_id: quotationId,
          OR: [{ failure_code: null }, { failure_code: { notIn: ['duplicate', 'auto_reply'] } }],
        },
        select: {
          id: true,
          received_at: true,
          message: { select: { sender_name: true, sender_address: true, body_text: true } },
        },
        orderBy: { received_at: 'desc' },
        take: 50,
      });
      const byEmail = emails.map((e) => ({
        id: e.id,
        rfqId: e.id,
        action: 'email',
        version: null,
        buyerName: e.message.sender_name || e.message.sender_address,
        note: newWords(e.message.body_text),
        createdAt: e.received_at,
      }));
      const byLink = items.map((r) => ({
        id: r.id,
        rfqId: null,
        action: r.action,
        version: r.version,
        buyerName: r.buyer_name,
        note: r.note,
        createdAt: r.created_at,
      }));
      return {
        items: [...byEmail, ...byLink].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
      };
    });
  }
}
