import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Redirect } from '@nestjs/common';
import { z } from 'zod';
import { getConfig } from '../../common/config.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, Public } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { UpdatesService } from './updates.service.js';

const AskSchema = z.object({
  email: z
    .string()
    .trim()
    .max(200)
    .refine((v) => z.email().safeParse(v).success, 'Check the email address.'),
  /** Hidden on the page. Only a program fills it in. */
  website: z.string().max(500).default(''),
});
const ConfirmSchema = z.object({ token: z.string().regex(/^[0-9a-f]{64}$/) });
const MineSchema = z.object({ on: z.boolean() });

/** Product updates by email: asking for them, confirming, and stopping them. */
@Controller('v1/updates')
export class UpdatesController {
  constructor(private readonly updates: UpdatesService) {}

  @Public()
  @Get()
  status() {
    return { open: this.updates.isOpen };
  }

  @Public()
  @Post()
  @HttpCode(204)
  async ask(@Body(new ZodValidationPipe(AskSchema)) body: z.infer<typeof AskSchema>): Promise<void> {
    if (!body.website) await this.updates.ask(body.email, 'website');
  }

  /** A button on our page and not the link itself, because mail scanners open every link. */
  @Public()
  @Post('confirm')
  @HttpCode(200)
  async confirm(@Body(new ZodValidationPipe(ConfirmSchema)) body: z.infer<typeof ConfirmSchema>) {
    await this.updates.confirm(body.token);
    return { ok: true };
  }

  /** The mail program's own “unsubscribe” posts here (RFC 8058), and so does the button on our page. */
  @Public()
  @Post('leave/:key')
  @HttpCode(200)
  async leave(@Param('key', ParseUUIDPipe) key: string) {
    await this.updates.leave({ key });
    return { ok: true };
  }

  /** Some mail programs open the address instead. */
  @Public()
  @Get('leave/:key')
  @Redirect()
  leavePage(@Param('key', ParseUUIDPipe) key: string) {
    return { url: `${getConfig().WEB_BASE_URL.replace(/\/$/, '')}/updates/leave#${key}`, statusCode: 302 };
  }

  @Get('mine')
  async mine(@CurrentSession() session: AuthenticatedSession) {
    return { open: this.updates.isOpen, state: await this.updates.stateOf(session.email) };
  }

  @Put('mine')
  async setMine(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(MineSchema)) body: z.infer<typeof MineSchema>) {
    if (body.on) await this.updates.ask(session.email, 'account');
    else await this.updates.leave({ email: session.email });
    return this.mine(session);
  }
}
