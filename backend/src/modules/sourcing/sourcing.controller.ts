import { Body, Controller, Get, HttpStatus, Param, Post, Query } from '@nestjs/common';
import { page, pageLimit } from '../../common/page-limit.js';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { plainNumber } from '../lists/list-reading.js';
import { visiblePage } from '../auth/request-visibility.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { SourcingService } from './sourcing.service.js';

const CreateVendorSchema = z.object({
  erpVendorId: z.string().min(1),
  name: z.string().min(1),
  emails: z.array(z.string().email()).default([]),
  preferredCategories: z.array(z.string()).default([]),
});

const CreateVendorReqSchema = z.object({
  lineIds: z.array(z.string().uuid()).min(1),
  vendorIds: z.array(z.string().uuid()).min(1),
  neededBy: z.string().nullable().optional(),
});

const IngestReplySchema = z.object({
  replyText: z.string().min(1),
  freightAmount: z
    .string()
    .transform((text, ctx) => {
      if (!text.trim()) return null;
      const amount = plainNumber(text.trim());
      if (amount === null) ctx.addIssue({ code: 'custom', message: `“${text}” is not an amount. Write the freight as 25 or 1,250.00` });
      return amount;
    })
    .nullable()
    .optional(),
});

const ApplyQuoteSchema = z.object({
  markupPct: z.string().optional(),
  targetMarginPct: z.string().optional(),
});

@Controller('v1')
export class SourcingController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly sourcing: SourcingService,
  ) {}

  @Get('vendors')
  async listVendors(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return { items: await tx.vendor.findMany({ orderBy: { name: 'asc' } }) };
    });
  }

  @Post('vendors')
  @RequirePermission('rules:manage')
  async createVendor(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(CreateVendorSchema)) body: z.infer<typeof CreateVendorSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      if (await tx.vendor.findFirst({ where: { erp_vendor_id: body.erpVendorId } })) {
        throw new AppError('VERSION_CONFLICT', `There is already a supplier with number ${body.erpVendorId}`, HttpStatus.CONFLICT);
      }
      return tx.vendor.create({
        data: {
          tenant_id: session.tenantId,
          erp_vendor_id: body.erpVendorId,
          name: body.name,
          emails: body.emails,
          preferred_categories: body.preferredCategories,
        },
      });
    });
  }

  @Post('quotes/:id/vendor-requests')
  @RequirePermission('quote:edit')
  async createRequests(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') quotationId: string,
    @Body(new ZodValidationPipe(CreateVendorReqSchema)) body: z.infer<typeof CreateVendorReqSchema>,
  ) {
    return this.sourcing.createVendorRequests({
      tenantId: session.tenantId,
      quotationId,
      userId: session.userId,
      lineIds: body.lineIds,
      vendorIds: body.vendorIds,
      neededBy: body.neededBy,
    });
  }

  @Get('vendor-requests')
  async listRequests(@CurrentSession() session: AuthenticatedSession, @Query('limit') limitRaw?: string) {
    const limit = pageLimit(limitRaw, 50);
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const visible = await visiblePage(tx, session, 'vendor_request', { limit: limit + 1 });
      const rows = await tx.vendorRequest.findMany({
        ...(visible ? { where: { id: { in: visible } } } : {}),
        include: {
          lines: true,
          quotes: { include: { lines: true } },
        },
        orderBy: { created_at: 'desc' },
        take: limit + 1,
      });
      const { items, hasMore } = page(rows, limit);
      const quotes = await tx.quotation.findMany({ where: { id: { in: items.map((r) => r.quotation_id) } }, select: { id: true, quote_number: true, rfq_id: true } });
      const quoteOf = new Map(quotes.map((q) => [q.id, q]));
      return {
        items: items.map((r) => ({ ...r, quoteNumber: quoteOf.get(r.quotation_id)?.quote_number ?? null, rfqId: quoteOf.get(r.quotation_id)?.rfq_id ?? null })),
        hasMore,
      };
    });
  }

  @Get('vendor-requests/:id')
  async getRequest(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const vr = await tx.vendorRequest.findUnique({
        where: { id },
        include: {
          lines: true,
          quotes: { include: { lines: true } },
        },
      });
      if (!vr) throw new AppError('NOT_FOUND', 'Vendor request not found', HttpStatus.NOT_FOUND);
      return vr;
    });
  }

  @Post('vendor-requests/:id/parse-reply')
  @RequirePermission('quote:edit')
  async parseReply(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(IngestReplySchema)) body: z.infer<typeof IngestReplySchema>,
  ) {
    return this.sourcing.ingestVendorReply({
      tenantId: session.tenantId,
      vendorRequestId: id,
      replyText: body.replyText,
      freightAmount: body.freightAmount,
    });
  }

  @Post('vendor-quotes/:id/apply')
  @RequirePermission('quote:edit')
  async applyQuote(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') vendorQuoteId: string,
    @Body(new ZodValidationPipe(ApplyQuoteSchema)) body: z.infer<typeof ApplyQuoteSchema>,
  ) {
    return this.sourcing.applyVendorQuote({
      tenantId: session.tenantId,
      vendorQuoteId,
      userId: session.userId,
      markupPct: body.markupPct,
      targetMarginPct: body.targetMarginPct,
    });
  }
}

