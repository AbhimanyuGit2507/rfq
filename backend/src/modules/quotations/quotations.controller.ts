import { Body, Controller, Delete, Get, HttpStatus, Param, Patch, Post, Res } from '@nestjs/common';
import {
  QuoteDecisionSchema,
  QuoteHeaderPatchSchema,
  QuoteLineCreateSchema,
  QuoteLinePatchSchema,
  QuoteLineSwapSchema,
  QuoteOutcomeSetSchema,
  QuoteSubmitSchema,
} from '@cd/contracts';
import type { Response } from 'express';
import { z } from 'zod';
import { buildMime } from '../mail/mime.js';
import { isLimitedToOwn } from '../auth/request-visibility.js';
import { goesWith } from './goes-with.js';
import { priceMemory } from '../pricing/price-memory.js';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AfterPlanEnded, CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { QuotationsService } from './quotations.service.js';

@Controller('v1/quotes')
export class QuotationsController {
  constructor(
    private readonly quotes: QuotationsService,
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
  ) {}

  @Get(':id')
  async getCurrent(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.quotes.getFullQuote(session.tenantId, id);
  }

  @Get(':id/versions')
  async listVersions(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const versions = await tx.quoteVersion.findMany({
        where: { quotation_id: id },
        orderBy: { version: 'desc' },
      });
      return { versions };
    });
  }

  @Get(':id/versions/:v')
  async getVersion(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Param('v') v: string,
  ) {
    return this.quotes.getFullQuote(session.tenantId, id, Number(v));
  }

  @Patch(':id/header')
  @RequirePermission('quote:edit')
  async editHeader(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QuoteHeaderPatchSchema)) body: z.infer<typeof QuoteHeaderPatchSchema>,
  ) {
    const { rowVersion, ...patch } = body;
    return this.quotes.editHeader({
      tenantId: session.tenantId,
      quotationId: id,
      userId: session.userId,
      rowVersion,
      patch,
    });
  }

  @Patch(':id/lines/:lineId')
  @RequirePermission('quote:edit')
  async editLine(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Param('lineId') lineId: string,
    @Body(new ZodValidationPipe(QuoteLinePatchSchema)) body: z.infer<typeof QuoteLinePatchSchema>,
  ) {
    const { rowVersion, ...patch } = body;
    return this.quotes.editLine({
      tenantId: session.tenantId,
      quotationId: id,
      lineId,
      rowVersion,
      patch,
    });
  }

  @Post(':id/lines')
  @RequirePermission('quote:edit')
  async addLine(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QuoteLineCreateSchema)) body: z.infer<typeof QuoteLineCreateSchema>,
  ) {
    const { rowVersion, ...lineBody } = body;
    return this.quotes.addLine({
      tenantId: session.tenantId,
      quotationId: id,
      rowVersion,
      body: lineBody,
    });
  }

  @Delete(':id/lines/:lineId')
  @RequirePermission('quote:edit')
  async deleteLine(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Param('lineId') lineId: string,
    @Body(new ZodValidationPipe(QuoteSubmitSchema)) body: z.infer<typeof QuoteSubmitSchema>,
  ) {
    return this.quotes.deleteLine({
      tenantId: session.tenantId,
      quotationId: id,
      lineId,
      rowVersion: body.rowVersion,
    });
  }

  @Post(':id/lines/:lineId/swap')
  @RequirePermission('quote:edit')
  async swapLine(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Param('lineId') lineId: string,
    @Body(new ZodValidationPipe(QuoteLineSwapSchema)) body: z.infer<typeof QuoteLineSwapSchema>,
  ) {
    return this.quotes.swapLineItem({
      tenantId: session.tenantId,
      quotationId: id,
      lineId,
      rowVersion: body.rowVersion,
      catalogItemId: body.catalogItemId,
    });
  }

  @Post(':id/refresh-live')
  @RequirePermission('quote:edit')
  async refreshLive(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.quotes.refreshLive(session.tenantId, id);
  }

  @Post(':id/submit')
  @RequirePermission('quote:submit')
  async submit(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QuoteSubmitSchema)) body: z.infer<typeof QuoteSubmitSchema>,
  ) {
    return this.quotes.submit({
      tenantId: session.tenantId,
      quotationId: id,
      userId: session.userId,
      rowVersion: body.rowVersion,
    });
  }

  @Post(':id/approve')
  @RequirePermission('quote:approve_exceptions')
  async approve(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QuoteDecisionSchema)) body: z.infer<typeof QuoteDecisionSchema>,
  ) {
    return this.quotes.managerDecision({
      tenantId: session.tenantId,
      quotationId: id,
      userId: session.userId,
      version: body.version,
      rowVersion: body.rowVersion,
      decision: 'approve',
      note: body.note,
    });
  }

  @Post(':id/reject')
  @RequirePermission('quote:approve_exceptions')
  async reject(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QuoteDecisionSchema)) body: z.infer<typeof QuoteDecisionSchema>,
  ) {
    return this.quotes.managerDecision({
      tenantId: session.tenantId,
      quotationId: id,
      userId: session.userId,
      version: body.version,
      rowVersion: body.rowVersion,
      decision: 'reject',
      note: body.note,
    });
  }

  @Post(':id/new-version')
  @RequirePermission('quote:edit')
  async newVersion(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.quotes.createNewVersion(session.tenantId, id, session.userId);
  }

  @Post(':id/mark-sent')
  @RequirePermission('quote:send')
  async markSent(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.quotes.markSent(session.tenantId, id, session.userId);
  }

  @Post(':id/outcome')
  @RequirePermission('quote:edit')
  async setOutcome(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(QuoteOutcomeSetSchema)) body: z.infer<typeof QuoteOutcomeSetSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const updated = await tx.quotation.update({
        where: { id },
        data: { outcome: body.outcome, outcome_reason: body.reason ?? null },
      });
      await tx.followup.updateMany({
        where: { quotation_id: id, status: { in: ['scheduled', 'drafted'] } },
        data: { status: 'cancelled', cancelled_reason: `outcome_${body.outcome}` },
      });
      return updated;
    });
  }

  @AfterPlanEnded()
  @Post(':id/render')
  async renderPdf(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.quotes.renderPdf(session.tenantId, id);
  }

  @Get(':id/price-memory')
  async memory(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    const found = await this.tenancy.withTenant(session.tenantId, async (tx) =>
      priceMemory(tx, id, { quoteNumbers: !(await isLimitedToOwn(tx, session)) }),
    );
    if (!found) throw new AppError('NOT_FOUND', 'Quotation not found', HttpStatus.NOT_FOUND);
    return found;
  }

  @Get(':id/goes-with')
  async goesWith(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return { items: await this.tenancy.withTenant(session.tenantId, (tx) => goesWith(tx, id)) };
  }

  @Get(':id/reply-text')
  async replyText(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.quotes.buildReplyText(session.tenantId, id);
  }

  @Get(':id/eml')
  async downloadEml(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Res() res: Response,
  ) {
    const enabled = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const s = await tx.tenantSettings.findUnique({ where: { tenant_id: session.tenantId } });
      const flags = (s?.feature_flags ?? {}) as Record<string, boolean>;
      return Boolean(flags.eml_draft);
    });
    if (!enabled) {
      throw new AppError('FORBIDDEN', 'eml_draft feature flag is not enabled for this tenant', HttpStatus.FORBIDDEN);
    }

    const { quotation, version } = await this.quotes.getFullQuote(session.tenantId, id);
    const reply = await this.quotes.buildReplyText(session.tenantId, id);
    const hdr = (version.header ?? {}) as Record<string, string | null>;
    const toAddr = hdr.contactEmail ?? '';
    const pdfRes = await this.quotes.renderPdf(session.tenantId, id);
    const pdfBuf = await this.storage.getObjectBuffer(pdfRes.pdfKey);
    const eml = buildMime({
      to: toAddr,
      subject: reply.subject,
      text: reply.text,
      draft: true,
      attachment: { filename: `${quotation.quote_number}.pdf`, contentType: 'application/pdf', content: pdfBuf },
    });

    res.setHeader('Content-Type', 'message/rfc822');
    res.setHeader('Content-Disposition', `attachment; filename="${quotation.quote_number}.eml"`);
    res.send(eml);
  }
}

