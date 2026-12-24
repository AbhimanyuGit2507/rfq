import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { CopilotService } from './copilot.service.js';

const IngestDocSchema = z.object({
  title: z.string().min(1).max(200),
  content: z.string().min(1),
});

const ChatSchema = z.object({
  conversationId: z.string().uuid().optional(),
  question: z.string().min(1).max(4000),
});

@Controller('v1/copilot')
export class CopilotController {
  constructor(
    private readonly copilot: CopilotService,
    private readonly tenancy: TenancyService,
  ) {}

  @Get('documents')
  async listDocs(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return { items: await tx.tenantDocument.findMany({ orderBy: { created_at: 'desc' } }) };
    });
  }

  @Post('documents')
  @RequirePermission('rules:manage')
  async ingestDoc(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(IngestDocSchema)) body: z.infer<typeof IngestDocSchema>,
  ) {
    return this.copilot.ingestDocument({
      tenantId: session.tenantId,
      userId: session.userId,
      title: body.title,
      content: body.content,
    });
  }

  @Get('conversations')
  async listConversations(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const items = await tx.copilotConversation.findMany({
        where: { user_id: session.userId },
        include: { messages: { orderBy: { created_at: 'asc' } } },
        orderBy: { updated_at: 'desc' },
        take: 25,
      });
      return { items };
    });
  }

  @Post('chat')
  async chat(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(ChatSchema)) body: z.infer<typeof ChatSchema>,
  ) {
    return this.copilot.chat({
      tenantId: session.tenantId,
      userId: session.userId,
      role: session.role,
      conversationId: body.conversationId,
      question: body.question,
    });
  }

  @Post('actions/:messageId/confirm')
  @RequirePermission('quote:edit')
  async confirmAction(
    @CurrentSession() session: AuthenticatedSession,
    @Param('messageId') messageId: string,
  ) {
    return this.copilot.confirmAction({
      tenantId: session.tenantId,
      userId: session.userId,
      role: session.role,
      messageId,
    });
  }
}

