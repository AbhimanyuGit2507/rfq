import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { KnowledgeService } from './knowledge.service.js';

const WordingsSchema = z.array(z.string().max(80)).min(1).max(20);
const AddSchema = z.object({ wordings: WordingsSchema });
const ChangeSchema = z.object({ wordings: WordingsSchema.optional(), accept: z.boolean().optional() });
const SharedSchema = z.object({ q: z.string().max(200).optional(), off: z.enum(['true', 'false']).default('false') });
const SwitchSchema = z.object({ key: z.string().min(1).max(200), on: z.boolean() });
const FileSchema = z.object({
  name: z.string().min(1).max(300),
  /** The file as base64. */
  content: z.string().min(1).regex(/^[A-Za-z0-9+/]+=*$/),
});

/** Wordings that mean the same: suggestions from quotes, the company's own, and the shared list. */
@Controller('v1/knowledge')
export class KnowledgeController {
  constructor(private readonly knowledge: KnowledgeService) {}

  @Get()
  @RequirePermission('aliases:manage')
  view(@CurrentSession() session: AuthenticatedSession) {
    return this.knowledge.view(session.tenantId);
  }

  @Get('shared')
  @RequirePermission('aliases:manage')
  shared(@CurrentSession() session: AuthenticatedSession, @Query(new ZodValidationPipe(SharedSchema)) q: z.infer<typeof SharedSchema>) {
    return this.knowledge.shared(session.tenantId, { q: q.q, off: q.off === 'true' });
  }

  @Post('shared')
  @HttpCode(200)
  @RequirePermission('aliases:manage')
  async switchShared(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(SwitchSchema)) body: z.infer<typeof SwitchSchema>) {
    await this.knowledge.switchShared(session, body.key, body.on);
    return { ok: true };
  }

  @Post('terms')
  @RequirePermission('aliases:manage')
  async add(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(AddSchema)) body: z.infer<typeof AddSchema>) {
    await this.knowledge.add(session, body.wordings);
    return { ok: true };
  }

  @Patch('terms/:id')
  @RequirePermission('aliases:manage')
  async change(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string, @Body(new ZodValidationPipe(ChangeSchema)) body: z.infer<typeof ChangeSchema>) {
    await this.knowledge.change(session, id, body);
    return { ok: true };
  }

  @Delete('terms/:id')
  @RequirePermission('aliases:manage')
  async remove(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string) {
    await this.knowledge.remove(session, id);
    return { ok: true };
  }

  @Post('file')
  @RequirePermission('aliases:manage')
  addFile(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(FileSchema)) body: z.infer<typeof FileSchema>) {
    return this.knowledge.addFile(session, body);
  }

  @Get('export')
  @RequirePermission('aliases:manage')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="our-terms.csv"')
  csv(@CurrentSession() session: AuthenticatedSession) {
    return this.knowledge.csv(session.tenantId);
  }
}
