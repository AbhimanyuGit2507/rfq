import { HttpStatus, Injectable } from '@nestjs/common';
import { firstName, inMoney, longDate } from '../../common/buyer-words.js';
import { reportError } from '../../common/error-tracking.js';
import { AppError } from '../../common/errors.js';
import { planEnded } from '../billing/plan.service.js';
import { logJson } from '../../common/logger.js';
import { AuditService } from '../audit/audit.service.js';
import { EventsGateway } from '../events/events.gateway.js';
import { LlmService } from '../llm/llm.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';

export const BUYER_REPLIED = 'buyer_replied';
export const QUOTE_REVISED = 'quote_revised';

function addBusinessDays(from: Date, businessDays: number): Date {
  const d = new Date(from.getTime());
  let remaining = businessDays;
  while (remaining > 0) {
    d.setUTCDate(d.getUTCDate() + 1);
    const day = d.getUTCDay();
    if (day !== 0 && day !== 6) remaining--;
  }
  return d;
}

/** What the email says about the prices of the quote. A date that has passed is no promise. */
export function priceValidity(validUntil: string | null | undefined, today = new Date().toISOString().slice(0, 10)): string {
  if (!validUntil) return '.';
  if (validUntil >= today) return `, and its prices are good until ${longDate(validUntil)}.`;
  return `. Its prices were good until ${longDate(validUntil)}. If you still need these items, reply and we will send you current prices.`;
}

@Injectable()
export class FollowupsService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly llm: LlmService,
    private readonly audit: AuditService,
    private readonly events: EventsGateway,
  ) {}

  async scheduleForSentQuote(
    tx: TenantTx,
    tenantId: string,
    quotationId: string,
  ): Promise<void> {
    const now = new Date();
    const steps = (await tx.tenantSettings.findUnique({ where: { tenant_id: tenantId }, select: { followup_days: true } }))?.followup_days ?? [3, 7, 14];
    for (const stepDays of steps) {
      const dueAt = addBusinessDays(now, stepDays);
      await tx.followup.upsert({
        where: {
          tenant_id_quotation_id_step: {
            tenant_id: tenantId,
            quotation_id: quotationId,
            step: stepDays,
          },
        },
        create: {
          tenant_id: tenantId,
          quotation_id: quotationId,
          step: stepDays,
          due_at: dueAt,
          status: 'scheduled',
        },
        update: {},
      });
      // Sending again starts the steps a reply or a revision had stopped, and rewrites waiting drafts.
      await tx.followup.updateMany({
        where: {
          quotation_id: quotationId,
          step: stepDays,
          OR: [{ status: 'drafted' }, { status: 'cancelled', cancelled_reason: { in: [BUYER_REPLIED, QUOTE_REVISED] } }],
        },
        data: { status: 'scheduled', cancelled_reason: null, draft_subject: null, draft_body: null, due_at: dueAt, updated_at: now },
      });
    }
  }

  async cancelAllForQuotation(
    tx: TenantTx,
    quotationId: string,
    reason: string,
  ): Promise<void> {
    await tx.followup.updateMany({
      where: {
        quotation_id: quotationId,
        status: { in: ['scheduled', 'drafted'] },
      },
      data: {
        status: 'cancelled',
        cancelled_reason: reason,
        updated_at: new Date(),
      },
    });
  }

  /** Processes due follow-ups across all active tenants (§19). */
  async runTick(targetTenantId?: string): Promise<{ drafted: number }> {
    const tenants = targetTenantId
      ? [{ id: targetTenantId }]
      : await this.platform.listActiveTenants();
    let drafted = 0;

    for (const t of tenants) {
      try {
        drafted += await this.runTickFor(t.id);
      } catch (err) {
        // One workspace's trouble must not cost the others their reminders.
        logJson('error', 'Follow-ups were not drafted for a workspace', { tenantId: t.id, err: (err as Error).message });
        void reportError(err, { where: 'followups.tick', tenantId: t.id });
      }
    }
    return { drafted };
  }

  private async runTickFor(tenantId: string): Promise<number> {
    let drafted = 0;
    const due = await this.tenancy.withTenant(tenantId, async (tx) => {
      if (await planEnded(tx)) return [];
      return tx.followup.findMany({
        where: { status: 'scheduled', due_at: { lte: new Date() } },
        take: 50,
      });
    });

    for (const f of due) {
      const quote = await this.tenancy.withTenant(tenantId, async (tx) => {
        const current = await tx.followup.findUnique({ where: { id: f.id } });
        // Another run, or a person, has dealt with this one. The later ones are still wanted.
        if (current?.status !== 'scheduled') return 'done' as const;
        const q = await tx.quotation.findUnique({ where: { id: f.quotation_id } });
        if (!q || q.outcome) return null;
        const v = await tx.quoteVersion.findUnique({
          where: {
            tenant_id_quotation_id_version: {
              tenant_id: tenantId,
              quotation_id: q.id,
              version: q.current_version,
            },
          },
        });
        return { q, v };
      });

      if (quote === 'done') continue;
      if (!quote?.v) {
        await this.tenancy.withTenant(tenantId, (tx) =>
          this.cancelAllForQuotation(tx, f.quotation_id, 'outcome_set'),
        );
        continue;
      }

      const hdr = (quote.v.header ?? {}) as Record<string, string | null>;
      let opener = 'Following up on the quotation we sent recently.';
      try {
        const { output } = await this.llm.run<{ opener: string }>(
          'draft_followup_opener',
          { quoteNumber: quote.q.quote_number, customerName: hdr.customerName, stepDays: f.step },
          { tenantId: tenantId },
        );
        opener = output.opener;
      } catch {
        // Deterministic fallback opener
      }

      const name = firstName(hdr.contactName);
      const subject = `Follow-up: Quote ${quote.q.quote_number}`;
      const body = `${name ? `Hi ${name}` : 'Hello'},\n\n${opener}\n\nQuote ${quote.q.quote_number} is ${inMoney(quote.v.total, hdr.currency)} in total${priceValidity(hdr.validUntil)}\n\nIf you would like to order, or if anything has changed, please reply to this email.`;

      const wonRace = await this.tenancy.withTenant(tenantId, async (tx) => {
        const claimed = await tx.followup.updateMany({
          where: { id: f.id, status: 'scheduled' },
          data: {
            status: 'drafted',
            draft_subject: subject,
            draft_body: body,
            updated_at: new Date(),
          },
        });
        if (claimed.count !== 1) return false;
        await tx.notification.create({
          data: {
            tenant_id: tenantId,
            user_id: quote.q.owner_user_id,
            kind: 'followup.due',
            payload: { followupId: f.id, quotationId: quote.q.id, quoteNumber: quote.q.quote_number },
          },
        });
        return true;
      });
      if (wonRace) {
        this.events.emitToTenant(tenantId, 'followup.due', { id: f.id });
        drafted++;
      }
    }

    return drafted;
  }

  async editText(tenantId: string, id: string, userId: string, text: { subject: string; body: string }) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const { count } = await tx.followup.updateMany({
        where: { id, status: 'drafted' },
        data: { draft_subject: text.subject, draft_body: text.body, updated_at: new Date() },
      });
      const f = await tx.followup.findUnique({ where: { id } });
      if (!f) throw new AppError('NOT_FOUND', 'Follow-up not found', HttpStatus.NOT_FOUND);
      if (count === 0) throw new AppError('INVALID_TRANSITION', 'This follow-up is not waiting to be sent any more', HttpStatus.CONFLICT);
      await this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action: 'followup.edited', entity: 'followup', entityId: id });
      return f;
    });
  }

  async updateStatus(
    tenantId: string,
    id: string,
    userId: string,
    action: 'skip' | 'cancel' | 'mark-sent',
  ) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const f = await tx.followup.findUnique({ where: { id } });
      if (!f) throw new AppError('NOT_FOUND', 'Follow-up not found', HttpStatus.NOT_FOUND);
      const nextStatus = action === 'skip' ? 'skipped' : action === 'cancel' ? 'cancelled' : 'sent';
      const updated = await tx.followup.update({
        where: { id },
        data: {
          status: nextStatus,
          ...(action === 'cancel' ? { cancelled_reason: 'manual_cancel' } : {}),
          ...(action === 'mark-sent' ? { sent_at: new Date() } : {}),
          updated_at: new Date(),
        },
      });
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: userId,
        action: `followup.${nextStatus}`,
        entity: 'followup',
        entityId: id,
      });
      return updated;
    });
  }
}

