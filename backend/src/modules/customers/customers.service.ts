import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { ExtractedHeader } from '@cd/contracts';
import { DEFAULT_JOB_OPTS, QUEUES } from '../understanding/pipeline.constants.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

const FREE_MAIL_DOMAINS = new Set([
  'gmail.com',
  'yahoo.com',
  'outlook.com',
  'hotmail.com',
  'aol.com',
  'icloud.com',
  'proton.me',
  'protonmail.com',
]);

@Injectable()
export class CustomersService {
  constructor(
    private readonly tenancy: TenancyService,
    @InjectQueue(QUEUES.MATCH) private readonly matchQueue: Queue,
  ) {}

  async resolveForRfq(params: { tenantId: string; rfqId: string; requestId: string }): Promise<void> {
    let shouldEnqueue = false;

    await this.tenancy.withTenant(params.tenantId, async (tx) => {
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

      // 2. Thread link to previous quote
      if (!customerId && rfq.related_quote_id) {
        const quote = await tx.quotation.findUnique({ where: { id: rfq.related_quote_id } });
        if (quote?.customer_id) {
          customerId = quote.customer_id;
          confidence = '0.970';
        }
      }

      // 3. Account number in header hints
      const acctNum = header.customerHints?.accountNumber?.trim();
      if (!customerId && acctNum) {
        const cust = await tx.customer.findFirst({
          where: { erp_customer_id: acctNum, is_active: true },
        });
        if (cust) {
          customerId = cust.id;
          confidence = '0.950';
        }
      }

      // 4. Sender domain in customers.email_domains (excluding free-mail)
      if (!customerId && senderDomain && !FREE_MAIL_DOMAINS.has(senderDomain)) {
        const matches = await tx.customer.findMany({
          where: { email_domains: { has: senderDomain }, is_active: true },
          orderBy: { updated_at: 'desc' },
        });
        if (matches.length === 1) {
          customerId = matches[0]!.id;
          confidence = '0.900';
        } else if (matches.length > 1) {
          customerId = matches[0]!.id;
          confidence = '0.700';
        }
      }

      // 5. Fuzzy company name via pg_trgm similarity >= 0.6
      const companyHint = header.customerHints?.companyName?.trim();
      if (!customerId && companyHint) {
        const fuzzy = await tx.$queryRaw<Array<{ id: string; sim: number }>>`
          SELECT id, similarity(name, ${companyHint}) AS sim
          FROM public.customers
          WHERE is_active AND similarity(name, ${companyHint}) >= 0.6
          ORDER BY sim DESC
          LIMIT 1
        `;
        if (fuzzy[0]) {
          customerId = fuzzy[0].id;
          confidence = Math.min(0.8, Math.max(0.6, Number(fuzzy[0].sim))).toFixed(3);
        }
      }

      await tx.stageRun.create({
        data: {
          tenant_id: params.tenantId,
          rfq_id: params.rfqId,
          stage: 'customers.resolve',
          attempt: 1,
          status: 'ok',
          output: { customerId, contactId, confidence } as object,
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
          stage: 'customers.resolve',
        },
      });
      shouldEnqueue = true;
    });

    if (shouldEnqueue) {
      await this.matchQueue.add(
        'match.lines',
        { tenantId: params.tenantId, entityId: params.rfqId, requestId: params.requestId },
        { ...DEFAULT_JOB_OPTS, jobId: `match:${params.tenantId}:${params.rfqId}` },
      );
    }
  }
}

