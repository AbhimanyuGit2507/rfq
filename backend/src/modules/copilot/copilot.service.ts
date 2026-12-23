import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { hasPermission, UserRole } from '@cd/contracts';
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
    const vectors = await this.embeddings.embedBatch(chunks);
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
          pending_action: (output.proposedAction ?? null) as object,
          action_status: output.proposedAction ? 'pending' : null,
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

  async confirmAction(params: {
    tenantId: string;
    userId: string;
    role: UserRole;
    messageId: string;
  }) {
    if (!hasPermission(params.role, 'quote:edit')) {
      throw new AppError('FORBIDDEN', 'Role cannot execute quote write actions', HttpStatus.FORBIDDEN);
    }
    return this.tenancy.withTenant(params.tenantId, async (tx) => {
      const asked = await tx.copilotMessage.findUnique({ where: { id: params.messageId } });
      if (!asked) throw new AppError('NOT_FOUND', 'Pending copilot action not found', HttpStatus.NOT_FOUND);
      await this.ownConversation(tx, params.userId, asked.conversation_id);
      // Atomic row-locked claim within transaction: rolls back cleanly on error & serializes concurrent calls
      const claimed = await tx.copilotMessage.updateMany({
        where: { id: params.messageId, action_status: 'pending' },
        data: { action_status: 'confirmed' },
      });
      if (claimed.count !== 1) {
        throw new AppError('INVALID_TRANSITION', 'Copilot action not pending or already executed', HttpStatus.CONFLICT);
      }
      const msg = await tx.copilotMessage.findUnique({ where: { id: params.messageId } });
      if (!msg || !msg.pending_action) {
        throw new AppError('NOT_FOUND', 'Pending copilot action not found', HttpStatus.NOT_FOUND);
      }
      const action = msg.pending_action as { type: string; summary: string; params?: Record<string, unknown> };
      let result: Record<string, unknown> = { executed: action.type };

      if (action.type === 'create_draft_quote') {
        const qId = crypto.randomUUID();
        const year = new Date().getUTCFullYear();
        const num = `Q-${year}-CP${crypto.randomInt(1000, 9999)}`;
        await tx.quotation.create({
          data: {
            id: qId,
            tenant_id: params.tenantId,
            quote_number: num,
            owner_user_id: params.userId,
            status: 'draft',
          },
        });
        await tx.quoteVersion.create({
          data: {
            tenant_id: params.tenantId,
            quotation_id: qId,
            version: 1,
            status: 'draft',
            header: { notes: `Created via Copilot: ${action.summary}` },
            subtotal: '0.00',
            freight_amount: '0.00',
            total: '0.00',
          },
        });
        result = { quotationId: qId, quoteNumber: num };
      } else if (action.type === 'schedule_followup') {
        const sent = await visiblePage(tx, params, 'quotation', { limit: 100, status: 'sent' });
        const latestSent = await tx.quotation.findFirst({
          where: { status: 'sent', outcome: null, ...(sent ? { id: { in: sent } } : {}) },
          orderBy: { updated_at: 'desc' },
        });
        if (!latestSent) {
          throw new AppError('VALIDATION_FAILED', 'No open sent quotation found to schedule follow-up', HttpStatus.BAD_REQUEST);
        }
        const dueAt = new Date(Date.now() + 3 * 86_400_000);
        const fu = await tx.followup.upsert({
          where: {
            tenant_id_quotation_id_step: {
              tenant_id: params.tenantId,
              quotation_id: latestSent.id,
              step: 99,
            },
          },
          create: {
            tenant_id: params.tenantId,
            quotation_id: latestSent.id,
            step: 99,
            due_at: dueAt,
            status: 'scheduled',
          },
          update: { due_at: dueAt, status: 'scheduled' },
        });
        result = { followupId: fu.id, quotationId: latestSent.id, quoteNumber: latestSent.quote_number };
      } else if (action.type === 'add_quote_line') {
        const drafts = await visiblePage(tx, params, 'quotation', { limit: 100, status: 'draft' });
        const latestDraft = await tx.quotation.findFirst({
          where: { status: 'draft', ...(drafts ? { id: { in: drafts } } : {}) },
          orderBy: { updated_at: 'desc' },
        });
        const firstItem = await tx.catalogItem.findFirst({ where: { is_active: true } });
        if (!latestDraft || !firstItem) {
          throw new AppError('VALIDATION_FAILED', 'Need an open draft quote and active catalog item', HttpStatus.BAD_REQUEST);
        }
        const ver = await tx.quoteVersion.findUnique({
          where: {
            tenant_id_quotation_id_version: {
              tenant_id: params.tenantId,
              quotation_id: latestDraft.id,
              version: latestDraft.current_version,
            },
          },
          include: { lines: true },
        });
        if (!ver || ver.frozen_at) {
          throw new AppError('INVALID_TRANSITION', 'Draft version is frozen', HttpStatus.CONFLICT);
        }
        const nextNo = ver.lines.reduce((m, l) => Math.max(m, l.line_no), 0) + 1;
        const unitPrice = firstItem.list_price?.toString() ?? '0';
        const line = await tx.quoteLine.create({
          data: {
            tenant_id: params.tenantId,
            version_id: ver.id,
            line_no: nextNo,
            catalog_item_id: firstItem.id,
            sku_snapshot: firstItem.sku,
            description_snapshot: firstItem.name,
            qty: '1',
            uom: firstItem.base_uom,
            conversion_factor: '1',
            base_qty: '1',
            unit_price: unitPrice,
            price_source: 'LIST_PRICE',
            extended_price: unitPrice,
          },
        });
        result = { quotationId: latestDraft.id, lineId: line.id, sku: firstItem.sku };
      }

      const updated = await tx.copilotMessage.update({
        where: { id: msg.id },
        data: { action_status: 'confirmed' },
      });
      await this.audit.log(tx, {
        tenantId: params.tenantId,
        actorType: 'user',
        actorId: params.userId,
        action: 'copilot.action_confirmed',
        entity: 'copilot_message',
        entityId: msg.id,
        after: result,
      });
      return { ok: true, message: updated, result };
    });
  }
}

