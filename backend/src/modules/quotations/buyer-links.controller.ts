import crypto from 'node:crypto';
import { Body, Controller, Get, HttpStatus, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { sha256Hex } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentSession, Public, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { FollowupsService } from '../followups/followups.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

const RespondSchema = z.object({
  action: z.enum(['accept', 'comment']),
  buyerName: z.string().min(1).max(200).optional(),
  note: z.string().max(2000).optional(),
});

/** A link shows one version. Once that version is revised its prices are no longer on offer. */
function assertCurrent(linkVersion: number, currentVersion: number): void {
  if (linkVersion !== currentVersion) {
    throw new AppError('INVALID_TRANSITION', 'This quote has been revised. Ask your supplier for the new link.', HttpStatus.CONFLICT);
  }
}

@Controller('v1')
export class BuyerLinksController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly followups: FollowupsService,
    private readonly audit: AuditService,
  ) {}

  @Post('quotes/:id/buyer-link')
  @RequirePermission('quote:send')
  async createBuyerLink(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') quotationId: string,
  ) {
    const rawToken = crypto.randomBytes(24).toString('hex');
    const tokenHash = sha256Hex(rawToken);
    const expiresAt = new Date(Date.now() + 14 * 86_400_000);
    const linkId = crypto.randomUUID();

    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const q = await tx.quotation.findUnique({ where: { id: quotationId } });
      if (!q) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
      if (q.status !== 'approved' && q.status !== 'sent') {
        throw new AppError('INVALID_TRANSITION', 'Approve or send quotation before creating buyer link', HttpStatus.CONFLICT);
      }
      await tx.buyerQuoteLink.create({
        data: {
          id: linkId,
          tenant_id: session.tenantId,
          quotation_id: q.id,
          version: q.current_version,
          token_hash: tokenHash,
          expires_at: expiresAt,
        },
      });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'quote.buyer_link_created',
        entity: 'buyer_quote_link',
        entityId: linkId,
      });
    });

    await this.platform.getPrismaClient().$executeRaw`
      SELECT platform.register_buyer_link(${tokenHash}, ${session.tenantId}::uuid, ${linkId}::uuid, ${expiresAt})
    `;

    return { token: rawToken, linkId, expiresAt };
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
      // Never expose internal costs or margins to buyers (§22 / M18)
      return {
        linkStatus: link.status,
        expiresAt: link.expires_at,
        quoteNumber: q.quote_number,
        version: v.version,
        header: v.header,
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
        })),
      };
    });
  }

  @Public()
  @Post('buyer-links/:token/respond')
  async respondBuyerLink(
    @Param('token') token: string,
    @Body(new ZodValidationPipe(RespondSchema)) body: z.infer<typeof RespondSchema>,
  ) {
    const tokenHash = sha256Hex(token);
    const routes = await this.platform.getPrismaClient().$queryRaw<
      Array<{ tenant_id: string; link_id: string }>
    >`SELECT tenant_id, link_id FROM platform.resolve_buyer_link(${tokenHash})`;
    const route = routes[0];
    if (!route) throw new AppError('NOT_FOUND', 'Buyer quote link invalid or expired', HttpStatus.NOT_FOUND);

    return this.tenancy.withTenant(route.tenant_id, async (tx) => {
      const link = await tx.buyerQuoteLink.findUnique({ where: { id: route.link_id } });
      if (!link) throw new AppError('NOT_FOUND', 'Link not found', HttpStatus.NOT_FOUND);
      if (link.expires_at.getTime() < Date.now()) {
        throw new AppError('NOT_FOUND', 'Buyer quote link expired', HttpStatus.NOT_FOUND);
      }
      if (link.status === 'accepted') {
        throw new AppError('INVALID_TRANSITION', 'Quote link has already been accepted', HttpStatus.CONFLICT);
      }
      // Locked so a revision cannot start between this check and the acceptance.
      const [q] = await tx.$queryRaw<Array<{ current_version: number }>>`
        SELECT current_version FROM public.quotations WHERE id = ${link.quotation_id}::uuid FOR UPDATE`;
      if (!q) throw new AppError('NOT_FOUND', 'Quote not found', HttpStatus.NOT_FOUND);
      assertCurrent(link.version, q.current_version);
      const nextStatus = body.action === 'accept' ? 'accepted' : 'commented';
      const updated = await tx.buyerQuoteLink.update({
        where: { id: link.id },
        data: {
          status: nextStatus,
          buyer_name: body.buyerName ?? null,
          buyer_note: body.note ?? null,
          responded_at: new Date(),
        },
      });
      if (body.action === 'accept') {
        await tx.quotation.update({ where: { id: link.quotation_id }, data: { outcome: 'won' } });
        await this.followups.cancelAllForQuotation(tx, link.quotation_id, 'buyer_accepted_link');
      }
      await this.audit.log(tx, {
        tenantId: route.tenant_id,
        actorType: 'system',
        action: `quote.buyer_link_${nextStatus}`,
        entity: 'buyer_quote_link',
        entityId: link.id,
        after: body,
      });
      return updated;
    });
  }
}

