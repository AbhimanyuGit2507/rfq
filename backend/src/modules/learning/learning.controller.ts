import { Body, Controller, Delete, Get, Header, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { LearningService } from './learning.service.js';

const ChangeSchema = z.object({ on: z.boolean().optional(), fill: z.boolean().optional() });
const EntriesSchema = z.object({ q: z.string().max(200).optional(), wrong: z.enum(['true', 'false']).default('false') });
const FileSchema = z.object({
  name: z.string().min(1).max(300),
  /** The file as base64. */
  content: z.string().min(1).regex(/^[A-Za-z0-9+/]+=*$/),
  columns: z.record(z.string(), z.number().int().min(0).max(500).nullable()).optional(),
  /** Without this the file is only checked. */
  save: z.boolean().default(false),
});

/** What the workspace's own quotes taught it: to look at, to switch, to load past quotes into, to take along and to delete. */
@Controller('v1/learning')
export class LearningController {
  constructor(private readonly learning: LearningService) {}

  @Get()
  @RequirePermission('aliases:manage')
  view(@CurrentSession() session: AuthenticatedSession) {
    return this.learning.view(session.tenantId);
  }

  @Patch()
  @RequirePermission('aliases:manage')
  async change(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(ChangeSchema)) body: z.infer<typeof ChangeSchema>) {
    await this.learning.change(session, body);
    return this.learning.view(session.tenantId);
  }

  @Delete()
  @RequirePermission('aliases:manage')
  forgetAll(@CurrentSession() session: AuthenticatedSession) {
    return this.learning.forgetAll(session);
  }

  @Get('entries')
  @RequirePermission('aliases:manage')
  async entries(@CurrentSession() session: AuthenticatedSession, @Query(new ZodValidationPipe(EntriesSchema)) q: z.infer<typeof EntriesSchema>) {
    return { items: await this.learning.entries(session.tenantId, { q: q.q, wrong: q.wrong === 'true' }) };
  }

  @Delete('entries/:id')
  @RequirePermission('aliases:manage')
  async forgetOne(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string) {
    await this.learning.forgetOne(session, id);
    return { ok: true };
  }

  @Get('export')
  @RequirePermission('admin:export')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="what-counterdesk-learned.csv"')
  csv(@CurrentSession() session: AuthenticatedSession) {
    return this.learning.csv(session.tenantId);
  }

  @Post('imports')
  @RequirePermission('aliases:manage')
  importPast(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(FileSchema)) body: z.infer<typeof FileSchema>) {
    return this.learning.importPast(session, body);
  }

  @Delete('imports/:id')
  @RequirePermission('aliases:manage')
  undoImport(@CurrentSession() session: AuthenticatedSession, @Param('id', ParseUUIDPipe) id: string) {
    return this.learning.undoImport(session, id);
  }

  @Post('setup')
  @HttpCode(200)
  @RequirePermission('admin:billing')
  async askForSetup(@CurrentSession() session: AuthenticatedSession) {
    await this.learning.askForSetup(session);
    return { ok: true };
  }
}
