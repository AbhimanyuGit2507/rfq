import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { AssistantService } from './assistant.service.js';
import { AssistantDocuments } from './documents.service.js';

const AskSchema = z.object({ conversationId: z.string().uuid().optional(), question: z.string().trim().min(1).max(2000), page: z.string().max(200).optional() });
const SettleSchema = z.object({ as: z.enum(['done', 'dismissed', 'undone']) });
const DocumentSchema = z.object({ title: z.string().trim().min(1).max(200), content: z.string().trim().min(1).max(60_000) });

@Controller('v1/assistant')
export class AssistantController {
  constructor(
    private readonly assistant: AssistantService,
    private readonly documents: AssistantDocuments,
  ) {}

  @Post('questions')
  ask(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(AskSchema)) body: z.infer<typeof AskSchema>) {
    return this.assistant.ask(session, body);
  }

  @Post('stop')
  @HttpCode(200)
  async stop(@CurrentSession() session: AuthenticatedSession) {
    await this.assistant.stop(session);
    return { ok: true };
  }

  @Get('conversations')
  async conversations(@CurrentSession() session: AuthenticatedSession) {
    return { items: await this.assistant.conversations(session) };
  }

  @Get('conversations/:id')
  async conversation(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string) {
    return { messages: await this.assistant.conversation(session, id) };
  }

  @Delete('conversations/:id')
  async forget(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string) {
    await this.assistant.forget(session, id);
    return { ok: true };
  }

  @Post('actions/:id')
  @HttpCode(200)
  async settle(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(SettleSchema)) body: z.infer<typeof SettleSchema>) {
    await this.assistant.settle(session, id, body.as);
    return { ok: true };
  }

  @Get('documents')
  async list(@CurrentSession() session: AuthenticatedSession) {
    return { items: await this.documents.list(session.tenantId) };
  }

  @Post('documents')
  @RequirePermission('rules:manage')
  add(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(DocumentSchema)) body: z.infer<typeof DocumentSchema>) {
    return this.documents.add({ tenantId: session.tenantId, userId: session.userId, ...body });
  }

  @Delete('documents/:id')
  @RequirePermission('rules:manage')
  async remove(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string) {
    await this.documents.remove({ tenantId: session.tenantId, userId: session.userId, id });
    return { ok: true };
  }
}
