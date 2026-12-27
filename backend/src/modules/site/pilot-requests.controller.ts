import { Body, Controller, Get, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { z } from 'zod';
import { getConfig } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { Public } from '../auth/auth.guard.js';
import { systemMail } from '../mail/system-mail.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { UpdatesService } from '../updates/updates.service.js';
import { PlatformService } from '../platform/platform.service.js';

/** Refused with a sentence the visitor can act on. */
const text = (max: number, message: string) => z.string().trim().max(max).refine((v) => v.length > 0, message);

const PilotRequestSchema = z.object({
  name: text(100, 'Fill in your name.'),
  company: text(150, 'Fill in your company.'),
  email: z
    .string()
    .trim()
    .max(200)
    .refine((v) => z.email().safeParse(v).success, 'Check the email address: we answer there.'),
  erp: text(50, 'Choose your ERP.'),
  note: z.string().trim().max(2000).default(''),
  /** The box about product updates, when it was ticked. */
  updates: z.string().max(10).default(''),
  /** Hidden on the page. Only a program fills it in. */
  website: z.string().max(500).default(''),
});

/** The form on the public site. What it holds is kept for the super admin panel, and goes on by email when there is an address for it. */
@Controller('v1/pilot-requests')
export class PilotRequestsController {
  constructor(
    private readonly mail: SystemMailService,
    private readonly platform: PlatformService,
    private readonly updates: UpdatesService,
  ) {}

  /** Open only when somebody will see what is asked. */
  @Public()
  @Get()
  async status() {
    return { open: (Boolean(getConfig().PILOT_REQUESTS_TO) && this.mail.configured) || (await this.platform.hasOperator()) };
  }

  @Public()
  @Post()
  @HttpCode(204)
  async ask(@Body(new ZodValidationPipe(PilotRequestSchema)) body: z.infer<typeof PilotRequestSchema>): Promise<void> {
    if (body.website) return;
    const to = getConfig().PILOT_REQUESTS_TO;
    const sent =
      Boolean(to) &&
      (await this.mail.send(
        to,
        // Without names: a subject is logged when a mail cannot be sent.
        'A pilot request from the website',
        systemMail({
          title: 'Somebody asks for a pilot',
          lines: [`${body.name}, ${body.company}`, body.email, `ERP: ${body.erp}`, ...body.note.split(/\n+/).filter((l) => l.trim())],
          button: { label: 'Answer by email', url: `mailto:${encodeURIComponent(body.email)}` },
          after: 'Replying to this message answers them as well.',
        }),
        { replyTo: body.email },
      ));
    if (!sent && !(await this.platform.hasOperator())) throw new AppError('INTERNAL', 'Your request was not sent. Try again in a minute.', HttpStatus.SERVICE_UNAVAILABLE);
    const { website: _hidden, updates, ...asked } = body;
    await this.platform.addPilotRequest(asked);
    if (updates && this.updates.isOpen) await this.updates.ask(body.email, 'pilot');
  }
}
