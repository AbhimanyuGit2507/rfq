import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { Public } from '../auth/auth.guard.js';
import { PlatformService } from '../platform/platform.service.js';
import { UpdatesSender } from '../updates/updates-sender.service.js';
import { UpdatesService } from '../updates/updates.service.js';
import type { Operator } from './operator-auth.service.js';
import { CurrentOperator, OperatorGuard } from './operator.guard.js';

const UpdateSchema = z
  .object({
    subject: z.string().trim().min(1, 'Write a subject').max(150).regex(/^[^\r\n]*$/),
    body: z.string().trim().min(1, 'Write the text').max(10_000),
    linkLabel: z.string().trim().max(60).nullish(),
    linkUrl: z
      .string()
      .trim()
      .max(500)
      .refine((v) => !v || /^https:\/\/[^\s/]+\.[^\s]+$/.test(v), 'The link has to start with https://')
      .nullish(),
  })
  .refine((u) => Boolean(u.linkLabel) === Boolean(u.linkUrl), 'A button needs both a text and a link');
const EmailSchema = z.object({ email: z.string().trim().min(3).max(254) });
const gone = (message: string) => new AppError('NOT_FOUND', message, HttpStatus.NOT_FOUND);

/** Product updates in the super admin panel. OperatorGuard is what opens it, not a customer's sign-in. */
@Public()
@UseGuards(OperatorGuard)
@Controller('v1/operator/updates')
export class OperatorUpdatesController {
  constructor(
    private readonly updates: UpdatesService,
    private readonly sender: UpdatesSender,
    private readonly platform: PlatformService,
  ) {}

  @Get()
  overview() {
    return this.updates.overview();
  }

  /** Exactly what others will get, to the operator's own address. */
  @Post('test')
  @HttpCode(200)
  async test(@CurrentOperator() by: Operator, @Body(new ZodValidationPipe(UpdateSchema)) body: z.infer<typeof UpdateSchema>) {
    await this.sender.sendTest(by.email, body);
    return { sentTo: by.email };
  }

  @Post()
  async send(@CurrentOperator() by: Operator, @Body(new ZodValidationPipe(UpdateSchema)) body: z.infer<typeof UpdateSchema>) {
    const made = await this.sender.start(by.id, body);
    await this.platform.logOperatorEvent({ operatorId: by.id, action: 'update.sent', detail: { id: made.id, subject: body.subject } });
    return made;
  }

  @Post(':id/stop')
  @HttpCode(200)
  async stop(@CurrentOperator() by: Operator, @Param('id', ParseUUIDPipe) id: string) {
    if (!(await this.sender.stop(id))) throw gone('This update is not being sent any more');
    await this.platform.logOperatorEvent({ operatorId: by.id, action: 'update.stopped', detail: { id } });
    return { ok: true };
  }

  @Post(':id/resume')
  @HttpCode(200)
  async resume(@CurrentOperator() by: Operator, @Param('id', ParseUUIDPipe) id: string) {
    if (!(await this.sender.resume(id))) throw gone('This update is not stopped');
    await this.platform.logOperatorEvent({ operatorId: by.id, action: 'update.resumed', detail: { id } });
    return { ok: true };
  }

  @Delete('subscribers')
  async forget(@CurrentOperator() by: Operator, @Body(new ZodValidationPipe(EmailSchema)) body: z.infer<typeof EmailSchema>) {
    if (!(await this.updates.forget(body.email))) throw gone('This address does not get updates');
    // Without the address: they asked to be forgotten.
    await this.platform.logOperatorEvent({ operatorId: by.id, action: 'update_subscriber.deleted' });
    return { ok: true };
  }
}
