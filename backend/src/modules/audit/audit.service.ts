import { Injectable } from '@nestjs/common';
import { TenantTx } from '../tenancy/tenancy.service.js';

export interface AuditLogInput {
  tenantId: string;
  actorType: 'user' | 'system' | 'job';
  actorId?: string | null;
  action: string;
  entity: string;
  entityId: string;
  before?: unknown;
  after?: unknown;
  requestId?: string | null;
  ip?: string | null;
}

@Injectable()
export class AuditService {
  async log(tx: TenantTx, input: AuditLogInput): Promise<void> {
    await tx.$executeRaw`
      INSERT INTO public.audit_events
        (tenant_id, actor_type, actor_id, action, entity, entity_id, before, after, request_id, ip)
      VALUES
        (
          ${input.tenantId}::uuid,
          ${input.actorType},
          ${input.actorId ?? null},
          ${input.action},
          ${input.entity},
          ${input.entityId},
          ${input.before !== undefined ? JSON.stringify(input.before) : null}::jsonb,
          ${input.after !== undefined ? JSON.stringify(input.after) : null}::jsonb,
          ${input.requestId ?? null},
          ${input.ip ?? null}::inet
        )
    `;
  }
}

