import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { EmbeddingService, formatPgVector } from '../catalog/embedding.service.js';
import { MeaningService } from '../catalog/meaning.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

const PASSAGE = 800;

/** Cuts a text at the ends of its paragraphs and sentences, into passages of about 800 characters. */
export function passages(text: string): string[] {
  const out: string[] = [];
  let now = '';
  const parts = text.replace(/\r/g, '').split(/(?<=\n\n)|(?<=[.!?]\s)|(?<=\n)/).flatMap((p) => p.match(new RegExp(`[\\s\\S]{1,${PASSAGE}}`, 'g')) ?? []);
  for (const p of parts) {
    if (now.length + p.length > PASSAGE && now.trim()) {
      out.push(now.trim());
      now = '';
    }
    now += p;
  }
  if (now.trim()) out.push(now.trim());
  return out;
}

/** The company's own texts the assistant can look into, such as its freight or returns policy. */
@Injectable()
export class AssistantDocuments {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly embeddings: EmbeddingService,
    private readonly meanings: MeaningService,
    private readonly audit: AuditService,
  ) {}

  list(tenantId: string) {
    return this.tenancy.withTenant(tenantId, (tx) => tx.tenantDocument.findMany({ select: { id: true, title: true, created_at: true }, orderBy: { created_at: 'desc' } }));
  }

  async add(p: { tenantId: string; userId: string; title: string; content: string }) {
    const texts = passages(p.content);
    const vectors = this.embeddings.embedBatch(texts);
    const id = crypto.randomUUID();
    await this.tenancy.withTenant(p.tenantId, async (tx) => {
      await tx.tenantDocument.create({ data: { id, tenant_id: p.tenantId, title: p.title, created_by: p.userId } });
      for (const [i, content] of texts.entries()) {
        const chunk = await tx.tenantDocumentChunk.create({ data: { tenant_id: p.tenantId, document_id: id, chunk_index: i, content } });
        await tx.$executeRaw`UPDATE public.tenant_document_chunks SET embedding = ${formatPgVector(vectors[i]!)}::vector WHERE id = ${chunk.id}::uuid`;
      }
      await this.audit.log(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'assistant.document_added', entity: 'tenant_document', entityId: id, after: { title: p.title } });
    });
    // Without it the text is found by its words, and the hourly round makes up for it.
    await this.meanings.readSoon(p.tenantId);
    return { id };
  }

  async remove(p: { tenantId: string; userId: string; id: string }): Promise<void> {
    await this.tenancy.withTenant(p.tenantId, async (tx) => {
      const { count } = await tx.tenantDocument.deleteMany({ where: { id: p.id } });
      if (!count) throw new AppError('NOT_FOUND', 'Document not found', HttpStatus.NOT_FOUND);
      await this.audit.log(tx, { tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'assistant.document_removed', entity: 'tenant_document', entityId: p.id });
    });
  }
}
