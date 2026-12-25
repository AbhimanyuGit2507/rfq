import { Body, Controller, Delete, Get, HttpStatus, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AfterPlanEnded, CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { MailService } from './mail.service.js';

const ConnectSchema = z.object({ provider: z.enum(['google', 'microsoft']) });
const CallbackSchema = z.object({ code: z.string().min(1).max(4000), state: z.string().min(1).max(2000) });
const SendSchema = z.object({
  to: z.string().trim().email('That email address is not complete'),
  subject: z.string().trim().min(1, 'Add a subject').max(200),
  body: z.string().trim().min(1, 'Write a message').max(20_000),
  idempotencyKey: z.string().uuid(),
});

@Controller('v1')
export class MailController {
  constructor(
    private readonly mail: MailService,
    private readonly tenancy: TenancyService,
  ) {}

  @Get('mail')
  status(@CurrentSession() session: AuthenticatedSession) {
    return this.mail.status(session);
  }

  @Post('mail/connect')
  @RequirePermission('quote:send')
  connectUrl(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(ConnectSchema)) body: z.infer<typeof ConnectSchema>) {
    return this.mail.connectUrl(session, body.provider);
  }

  @Post('mail/callback')
  @RequirePermission('quote:send')
  connect(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(CallbackSchema)) body: z.infer<typeof CallbackSchema>) {
    return this.mail.connect(session, body.code, body.state);
  }

  @AfterPlanEnded()
  @Delete('mail')
  disconnect(@CurrentSession() session: AuthenticatedSession) {
    return this.mail.disconnect(session);
  }

  @Get('quotes/:id/email-draft')
  draft(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.mail.draft(session, id);
  }

  @Post('quotes/:id/send-email')
  @RequirePermission('quote:send')
  send(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(SendSchema)) body: z.infer<typeof SendSchema>,
  ) {
    return this.mail.sendQuote(session, id, body);
  }

  /** One click: the drafted follow-up goes to the buyer as written. */
  @Post('followups/:id/send')
  @RequirePermission('quote:send')
  async sendFollowup(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    const followup = await this.tenancy.withTenant(session.tenantId, (tx) => tx.followup.findUnique({ where: { id } }));
    if (!followup) throw new AppError('NOT_FOUND', 'Follow-up not found', HttpStatus.NOT_FOUND);
    if (followup.status !== 'drafted' || !followup.draft_body) {
      throw new AppError('INVALID_TRANSITION', 'This follow-up is not waiting to be sent', HttpStatus.CONFLICT);
    }
    const draft = await this.mail.draft(session, followup.quotation_id);
    if (!draft.to) throw new AppError('VALIDATION_FAILED', 'The quote has no buyer email address', HttpStatus.BAD_REQUEST);
    // The follow-up's own id is the key, so it can only ever go once.
    return this.mail.sendQuote(session, followup.quotation_id, {
      to: draft.to,
      subject: followup.draft_subject ?? draft.subject,
      body: followup.draft_body,
      idempotencyKey: followup.id,
      followupId: followup.id,
    });
  }
}
