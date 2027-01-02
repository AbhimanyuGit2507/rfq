import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ExtractedHeader } from '@cd/contracts';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { lockRfqStage } from '../understanding/rfq-lock.js';
import { inTurn } from '../understanding/turns.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { FREE_MAIL_DOMAINS } from './free-mail.js';

@Injectable()
export class CustomersService {
  constructor(
    private readonly tenancy: TenancyService,
    @InjectQueue(QUEUES.MATCH) private readonly matchQueue: Queue,
  ) {}

  async resolveForRfq(params: { tenantId: string; rfqId: string; requestId: string }): Promise<void> {
    let shouldEnqueue = false;

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
      await lockRfqStage(tx, params.rfqId);
      const rfq = await tx.rfq.findUnique({
        where: { id: params.rfqId },
        include: { message: true },
      });
      if (rfq?.stage === 'customers.resolve') {
        // Saved on an earlier attempt that failed before the next job was queued.
        shouldEnqueue = true;
        return;
      }
      if (!rfq || rfq.stage !== 'understand.extract') return;

      let customerId: string | null = rfq.customer_id;
      let contactId: string | null = rfq.contact_id;
      let confidence: string | null = rfq.customer_id ? '1.000' : null;

      const senderEmail = rfq.message.sender_address.trim().toLowerCase();
      const senderDomain = senderEmail.split('@')[1] ?? '';
      const header = (rfq.header ?? {}) as Partial<ExtractedHeader>;

      // 1. Exact sender email match in customer_contacts
      if (!customerId) {
        const contact = await tx.customerContact.findFirst({
          where: { email_norm: senderEmail },
        });
        if (contact) {
          customerId = contact.customer_id;
          contactId = contact.id;
          confidence = '0.980';
        }
      }

      const active = { select: { id: true, name: true }, where: { is_active: true } } as const;

      // 2. Sender domain in customers.email_domains (excluding free-mail)
      const ownDomain = senderDomain && !FREE_MAIL_DOMAINS.has(senderDomain);
      const sameDomain = ownDomain
        ? await tx.customer.findMany({
            ...active,
            where: { ...active.where, email_domains: { has: senderDomain } },
            orderBy: { updated_at: 'desc' },
          })
        : [];
      if (!customerId && sameDomain.length === 1) {
        customerId = sameDomain[0]!.id;
        confidence = '0.900';
      }

      // 3. What the message says about itself. Anyone can write an account number, a quote number or a
      // company name, and the customer decides the prices, so these are put to the rep and not used.
      let guess: { id: string; name: string; reason: string } | null = null;
      if (!customerId) {
        const quoted = rfq.related_quote_id
          ? await tx.quotation.findUnique({ where: { id: rfq.related_quote_id }, select: { customer_id: true } })
          : null;
        const account = header.customerHints?.accountNumber?.trim();
        const company = header.customerHints?.companyName?.trim();
        const offer = (c: { id: string; name: string } | null | undefined, reason: string) => {
          if (c && !guess) guess = { id: c.id, name: c.name, reason };
        };
        // Typed or pasted by a colleague, who can see whether it is right.
        const pasted = rfq.message.channel === 'UPLOAD' ? header.contact?.email?.trim().toLowerCase() : undefined;
        if (pasted) {
          const domain = pasted.split('@')[1] ?? '';
          const known = await tx.customerContact.findFirst({ where: { email_norm: pasted }, select: { customer_id: true } });
          offer(
            await tx.customer.findFirst({
              ...active,
              where: { ...active.where, ...(known ? { id: known.customer_id } : { email_domains: { has: FREE_MAIL_DOMAINS.has(domain) ? '' : domain } }) },
            }),
            `the text is from ${pasted}`,
          );
        }
        if (quoted?.customer_id) {
          offer(await tx.customer.findFirst({ ...active, where: { ...active.where, id: quoted.customer_id } }), 'they answer a quote sent to this customer');
        }
        if (account) {
          offer(await tx.customer.findFirst({ ...active, where: { ...active.where, erp_customer_id: account } }), `they gave account number ${account}`);
        }
        offer(sameDomain[0], `${sameDomain.length} customers use this email domain`);
        if (company && !guess) {
          const [similar] = await tx.$queryRaw<Array<{ id: string; name: string }>>`
            SELECT id, name
            FROM public.customers
            WHERE is_active AND similarity(name, ${company}) >= 0.6
            ORDER BY similarity(name, ${company}) DESC
            LIMIT 1
          `;
          offer(similar, `they wrote “${company}”`);
        }
      }

      // Someone who puts a request in themselves works on it. Otherwise it goes to the customer's rep.
      const rep =
        rfq.message.channel === 'UPLOAD'
          ? { email: senderEmail }
          : customerId
            ? { id: (await tx.customer.findUnique({ where: { id: customerId }, select: { owner_user_id: true } }))?.owner_user_id ?? undefined }
            : {};
      const owner =
        !rfq.owner_user_id && Object.values(rep).some(Boolean)
          ? await tx.user.findFirst({ where: { ...rep, status: 'active', role: { not: 'readonly' } }, select: { id: true } })
          : null;

      await tx.stageRun.create({
        data: {
          tenant_id: params.tenantId,
          rfq_id: params.rfqId,
          stage: 'customers.resolve',
          attempt: 1,
          status: 'ok',
          output: { customerId, contactId, confidence, guess } as object,
          started_at: new Date(),
          finished_at: new Date(),
        },
      });

      await tx.rfq.update({
        where: { id: params.rfqId },
        data: {
          customer_id: customerId,
          contact_id: contactId,
          customer_confidence: confidence,
          ...(owner ? { owner_user_id: owner.id } : {}),
          header: { ...(rfq.header as object), customerGuess: guess } as object,
          stage: 'customers.resolve',
        },
      });
      shouldEnqueue = true;
    });

    if (shouldEnqueue) {
      await this.matchQueue.add(
        'match.lines',
        { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
        await inTurn(this.tenancy, params.tenantId, `match:${params.tenantId}:${params.rfqId}`, { rfqId: params.rfqId }),
      );
    }
  }
}

