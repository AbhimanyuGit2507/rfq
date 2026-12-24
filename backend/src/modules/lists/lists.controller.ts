import { Body, Controller, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { LIST_KINDS } from './list-reading.js';
import { ListsService } from './lists.service.js';

const FileSchema = z.object({
  name: z.string().min(1).max(300),
  /** The file as base64. */
  content: z.string().min(1).regex(/^[A-Za-z0-9+/]+=*$/),
});

const ListSchema = FileSchema.extend({
  kind: z.enum(LIST_KINDS),
  /** Which column holds each field, counted from 0. Without it the columns are found by name. */
  columns: z.record(z.string(), z.number().int().min(0).max(500).nullable()).optional(),
  /** Without this the list is only checked. */
  save: z.boolean().default(false),
});

@Controller('v1/lists')
export class ListsController {
  constructor(private readonly lists: ListsService) {}

  /** The same file as text, for the item import, which reads CSV. */
  @Post('as-csv')
  @RequirePermission('admin:users')
  async asCsv(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(FileSchema)) body: z.infer<typeof FileSchema>) {
    return { csvText: await this.lists.asCsv(session.tenantId, body.name, body.content) };
  }

  @Post()
  @RequirePermission('rules:manage')
  async read(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(ListSchema)) body: z.infer<typeof ListSchema>) {
    return this.lists.read({ tenantId: session.tenantId, userId: session.userId, ...body });
  }
}
