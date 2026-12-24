import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { UserRole } from '@cd/contracts';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { EmbeddingService, formatPgVector } from '../catalog/embedding.service.js';
import { LlmService } from '../llm/llm.service.js';
import { CopilotOutput } from '../llm/llm.types.js';
import { visiblePage } from '../auth/request-visibility.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';

@Injectable()
export class CopilotService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly embeddings: EmbeddingService,
    private readonly llm: LlmService,
    private readonly audit: AuditService,
  ) {}

  async ingestDocument(params: { tenantId: string; userId: string; title: string; content: string }) {
    const chunks: string[] = [];
    for (let i = 0; i < params.content.length; i += 800) {
      const piece = params.content.slice(i, i + 800).trim();
      if (piece) chunks.push(piece);
    }
    const vectors = this.embeddings.embedBatch(chunks);
    const docId = crypto.randomUUID();

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      await tx.tenantDocument.create({
        data: {
          id: docId,
          tenant_id: params.tenantId,
          title: params.title,
          created_by: params.userId,
        },
      });
      for (let idx = 0; idx < chunks.length; idx++) {
        const chunkId = crypto.randomUUID();
        await tx.tenantDocumentChunk.create({
          data: {
            id: chunkId,
            tenant_id: params.tenantId,
            document_id: docId,
            chunk_index: idx,
            content: chunks[idx]!,
          },
        });
        const vec = vectors[idx];
        if (vec) {
          await tx.$executeRaw`
            UPDATE public.tenant_document_chunks
            SET embedding = ${formatPgVector(vec)}::vector
            WHERE id = ${chunkId}::uuid
          `;
        }
      }
      await this.audit.log(tx, {
        tenantId: params.tenantId,
        actorType: 'user',
        actorId: params.userId,
        action: 'copilot.document_ingested',
        entity: 'tenant_document',
        entityId: docId,
        after: { title: params.title, chunks: chunks.length },
      });
    });

    return { documentId: docId, chunks: chunks.length };
  }

  async chat(params: {
    tenantId: string;
    userId: string;
    role: UserRole;
    conversationId?: string;
    question: string;
  }) {
    const qVec = this.embeddings.hashEmbed(params.question);
    const vecStr = formatPgVector(qVec);

    const context = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      if (params.conversationId) await this.ownConversation(tx, params.userId, params.conversationId);
      const visible = await visiblePage(tx, params, 'quotation', { limit: 5 });
      const [sopHits, itemHits, openQuotes] = await Promise.all([
        tx.$queryRaw<Array<{ title: string; content: string }>>`
          SELECT d.title, c.content
          FROM public.tenant_document_chunks c
          JOIN public.tenant_documents d ON d.id = c.document_id
          WHERE c.embedding IS NOT NULL
          ORDER BY c.embedding <=> ${vecStr}::vector
          LIMIT 3
        `,
        tx.catalogItem.findMany({
          where: { is_active: true },
          select: { sku: true, name: true, list_price: true, qty_available_cache: true },
          take: 5,
        }),
        tx.quotation.findMany({
          ...(visible ? { where: { id: { in: visible } } } : {}),
          select: { id: true, quote_number: true, status: true },
          orderBy: { created_at: 'desc' },
          take: 5,
        }),
      ]);

      return {
        sops: sopHits,
        items: itemHits.map((i) => `${i.sku}: ${i.name} (qty ${i.qty_available_cache ?? '0'})`),
        quotes: openQuotes.map((q) => `${q.quote_number} (${q.status})`),
      };
    });

    const contextSummary = [
      ...context.sops.map((s) => `[SOP: ${s.title}] ${s.content}`),
      ...(context.items.length ? [`[Catalog] ${context.items.join('; ')}`] : []),
      ...(context.quotes.length ? [`[Recent Quotes] ${context.quotes.join('; ')}`] : []),
    ].join('\n');

    const { output } = await this.llm.run<CopilotOutput>(
      'copilot',
      { question: params.question, contextSummary },
      { tenantId: params.tenantId },
    );

    const saved = await this.tenancy.withTenant(params.tenantId, async (tx) => {
      const convId = params.conversationId ?? crypto.randomUUID();
      if (!params.conversationId) {
        await tx.copilotConversation.create({
          data: {
            id: convId,
            tenant_id: params.tenantId,
            user_id: params.userId,
            title: params.question.slice(0, 80),
          },
        });
      }
      await tx.copilotMessage.create({
        data: {
          tenant_id: params.tenantId,
          conversation_id: convId,
          role: 'user',
          content: params.question,
        },
      });
      const assistantMsg = await tx.copilotMessage.create({
        data: {
          tenant_id: params.tenantId,
          conversation_id: convId,
          role: 'assistant',
          content: output.answer,
          tool_calls: context as object,
        },
      });
      await this.audit.log(tx, {
        tenantId: params.tenantId,
        actorType: 'user',
        actorId: params.userId,
        action: 'copilot.chat',
        entity: 'copilot_message',
        entityId: assistantMsg.id,
      });
      return { conversationId: convId, message: assistantMsg };
    });

    return saved;
  }

  /** A conversation belongs to the person who started it. */
  private async ownConversation(tx: TenantTx, userId: string, conversationId: string): Promise<void> {
    const own = await tx.copilotConversation.findFirst({ where: { id: conversationId, user_id: userId }, select: { id: true } });
    if (!own) throw new AppError('NOT_FOUND', 'Conversation not found', HttpStatus.NOT_FOUND);
  }
}
