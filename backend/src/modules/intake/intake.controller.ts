import crypto from 'node:crypto';
import { Body, Controller, Headers, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import { z } from 'zod';
import { getConfig } from '../../common/config.js';
import { constantTimeEqual } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, Public, RequirePermission } from '../auth/auth.guard.js';
import type { RequestWithSession } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { IntakeService } from './intake.service.js';

const InboundMailWebhookSchema = z.object({
  recipient: z.string().email(),
  rawMimeBase64: z.string().min(1),
});

const PostmarkSchema = z.object({ OriginalRecipient: z.string().email(), RawEmail: z.string().min(1) });

const UploadInitSchema = z.object({
  files: z
    .array(
      z.object({
        filename: z.string().min(1),
        mimeType: z.string().min(1),
        sizeBytes: z.number().int().positive(),
      }),
    )
    .min(1)
    .max(20),
});

const UploadCompleteSchema = z.object({
  subject: z.string().optional(),
  bodyText: z.string().optional(),
  customerId: z.string().uuid().optional(),
  files: z
    .array(
      z.object({
        attachmentId: z.string().uuid(),
        filename: z.string().min(1),
        mimeType: z.string().min(1),
        sizeBytes: z.number().int().positive(),
        storageKey: z.string().min(1),
      }),
    )
    .max(20),
}).refine((b) => b.files.length > 0 || Boolean(b.bodyText?.trim()), { message: 'Paste the email or choose a file' });

@Controller('v1')
export class IntakeController {
  constructor(private readonly intake: IntakeService) {}

  @Public()
  @Post('webhooks/inbound-mail')
  @HttpCode(200)
  async inboundMail(
    @Headers('x-webhook-signature') signature: string | undefined,
    @Body(new ZodValidationPipe(InboundMailWebhookSchema)) body: z.infer<typeof InboundMailWebhookSchema>,
    @Req() req: RequestWithSession,
  ) {
    const cfg = getConfig();
    const expectedSig = crypto
      .createHmac('sha256', cfg.INBOUND_MAIL_WEBHOOK_SECRET)
      .update(`${body.recipient}|${body.rawMimeBase64}`)
      .digest('hex');

    if (!signature || !constantTimeEqual(signature, expectedSig)) {
      throw new AppError('UNAUTHENTICATED', 'Invalid inbound mail webhook signature', HttpStatus.UNAUTHORIZED);
    }

    const res = await this.intake.handleInboundWebhook({
      recipient: body.recipient,
      rawMime: Buffer.from(body.rawMimeBase64, 'base64'),
      requestId: req.requestId ?? crypto.randomUUID(),
    });
    return res;
  }

  /**
   * Postmark's inbound webhook, with "Include raw email content" on. Its URL carries the password
   * (https://inbound:<secret>@api…), which configureHttp checks before it reads the body.
   */
  @Public()
  @Post('webhooks/inbound-mail/postmark')
  @HttpCode(200)
  async postmark(@Body(new ZodValidationPipe(PostmarkSchema)) body: z.infer<typeof PostmarkSchema>, @Req() req: RequestWithSession) {
    return this.intake.handleInboundWebhook({
      recipient: body.OriginalRecipient,
      rawMime: Buffer.from(body.RawEmail, 'utf8'),
      requestId: req.requestId ?? crypto.randomUUID(),
    });
  }

  @Post('rfqs/upload')
  @RequirePermission('quote:edit')
  async initUpload(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(UploadInitSchema)) body: z.infer<typeof UploadInitSchema>,
  ) {
    return this.intake.createUploadSession({
      tenantId: session.tenantId,
      files: body.files,
    });
  }

  @Post('rfqs/upload/:id/complete')
  @RequirePermission('quote:edit')
  async completeUpload(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id', new ZodValidationPipe(z.string().uuid())) uploadId: string,
    @Body(new ZodValidationPipe(UploadCompleteSchema)) body: z.infer<typeof UploadCompleteSchema>,
    @Req() req: RequestWithSession,
  ) {
    return this.intake.completeUpload({
      tenantId: session.tenantId,
      userId: session.userId,
      userEmail: session.email,
      userName: session.name,
      uploadId,
      subject: body.subject,
      bodyText: body.bodyText,
      customerId: body.customerId,
      files: body.files,
      requestId: req.requestId ?? crypto.randomUUID(),
    });
  }
}

