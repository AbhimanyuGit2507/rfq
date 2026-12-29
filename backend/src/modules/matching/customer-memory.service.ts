import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { TenancyService, TenantTx } from '../tenancy/tenancy.service.js';
import { forgetTermsFromQuotes } from '../knowledge/forget.js';

/** Wording two customers mean the same item by is used for everyone. It takes two that agree to being remembered. */
export const CUSTOMERS_FOR_SHARED = 2;

/** How many customers with their memory on confirmed this item for this wording. */
export async function customersWhoMean(tx: TenantTx, wording: string, itemId: string): Promise<number> {
  const [row] = await tx.$queryRaw<Array<{ n: number }>>`
    SELECT count(DISTINCT a.customer_id)::int AS n
    FROM public.sku_aliases a
    JOIN public.customers c ON c.tenant_id = a.tenant_id AND c.id = a.customer_id AND c.memory_on
    WHERE a.raw_text_norm = ${wording} AND a.catalog_item_id = ${itemId}::uuid AND a.status = 'active' AND a.confirmations > 0
  `;
  return row!.n;
}

type Actor = { tenantId: string; userId: string };

/** What confirmed quotes taught us about one customer: to look at, to switch off and to wipe (ADR-034). */
@Injectable()
export class CustomerMemoryService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly audit: AuditService,
  ) {}

  async view(tenantId: string, customerId: string) {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const customer = await this.customer(tx, customerId);
      const shown = { include: { catalog_item: { select: { sku: true, name: true } } }, orderBy: { updated_at: 'desc' }, take: 100 } as const;
      const learned = { customer_id: customerId, source: 'LEARNED' };
      const [wordings, wordingCount, numbers, numberCount] = [
        await tx.skuAlias.findMany({ where: { customer_id: customerId }, ...shown }),
        await tx.skuAlias.count({ where: { customer_id: customerId } }),
        await tx.customerPartNumber.findMany({ where: learned, ...shown }),
        await tx.customerPartNumber.count({ where: learned }),
      ];
      const people = await tx.user.findMany({
        where: { id: { in: wordings.flatMap((w) => w.verified_by ?? []) } },
        select: { id: true, name: true },
      });
      const nameOf = new Map(people.map((p) => [p.id, p.name]));
      return {
        on: customer.memory_on,
        wordingCount,
        numberCount,
        wordings: wordings.map((w) => ({
          id: w.id,
          text: w.raw_text_norm,
          sku: w.catalog_item.sku,
          itemName: w.catalog_item.name,
          timesConfirmed: w.confirmations,
          confirmedBy: nameOf.get(w.verified_by ?? '') ?? null,
          confirmedAt: w.confirmations > 0 ? w.last_used_at : null,
          inUse: w.status === 'active',
        })),
        numbers: numbers.map((n) => ({ id: n.id, text: n.part_number_raw, sku: n.catalog_item.sku, itemName: n.catalog_item.name })),
      };
    });
  }

  /** Off: nothing new is learned from this customer, and nothing learned from them is used, for them or for others. */
  async setOn(actor: Actor, customerId: string, on: boolean) {
    await this.tenancy.withTenant(actor.tenantId, async (tx) => {
      const before = await this.customer(tx, customerId);
      if (before.memory_on === on) return;
      await tx.customer.update({ where: { id: customerId }, data: { memory_on: on, updated_at: new Date() } });
      if (!on) {
        const wordings = await tx.skuAlias.findMany({ where: { customer_id: customerId }, select: { raw_text_norm: true } });
        await this.dropSharedWithoutSupport(tx, wordings.map((w) => w.raw_text_norm));
      }
      await this.log(tx, actor, customerId, on ? 'customer.memory_on' : 'customer.memory_off');
    });
  }

  /** Removes everything learned from this customer for good. Their requests, quotes and lists stay. */
  async forgetAll(actor: Actor, customerId: string) {
    return this.tenancy.withTenant(actor.tenantId, async (tx) => {
      await this.customer(tx, customerId);
      const gone = await tx.$queryRaw<Array<{ raw_text_norm: string }>>`
        DELETE FROM public.sku_aliases WHERE customer_id = ${customerId}::uuid RETURNING raw_text_norm
      `;
      const numbers = await tx.customerPartNumber.deleteMany({ where: { customer_id: customerId, source: 'LEARNED' } });
      await this.dropSharedWithoutSupport(tx, gone.map((g) => g.raw_text_norm));
      const examples = await tx.learningExample.deleteMany({ where: { customer_id: customerId } });
      await forgetTermsFromQuotes(tx, { customerId });
      const removed = { wordings: gone.length, numbers: numbers.count, examples: examples.count };
      // What was forgotten is not written down again here.
      await this.log(tx, actor, customerId, 'customer.memory_wiped', removed);
      return removed;
    });
  }

  async forgetOne(actor: Actor, customerId: string, kind: 'wordings' | 'numbers', id: string) {
    await this.tenancy.withTenant(actor.tenantId, async (tx) => {
      if (kind === 'numbers') {
        const { count } = await tx.customerPartNumber.deleteMany({ where: { id, customer_id: customerId, source: 'LEARNED' } });
        if (count === 0) throw new AppError('NOT_FOUND', 'That part number is no longer remembered', HttpStatus.NOT_FOUND);
      } else {
        const wording = await tx.skuAlias.findFirst({ where: { id, customer_id: customerId } });
        if (!wording) throw new AppError('NOT_FOUND', 'That wording is no longer remembered', HttpStatus.NOT_FOUND);
        await tx.skuAlias.delete({ where: { id } });
        await tx.learningExample.deleteMany({ where: { customer_id: customerId, wording: wording.raw_text_norm } });
        await this.dropSharedWithoutSupport(tx, [wording.raw_text_norm]);
        await forgetTermsFromQuotes(tx, { customerId, wording: wording.raw_text_norm });
      }
      await this.log(tx, actor, customerId, 'customer.memory_removed', { [kind]: 1 });
    });
  }

  /** Wording used for everyone goes once fewer than two customers stand behind it. */
  private async dropSharedWithoutSupport(tx: TenantTx, wordings: string[]): Promise<void> {
    if (wordings.length === 0) return;
    const unsupported = Prisma.sql`
      s.customer_id IS NULL AND s.raw_text_norm IN (SELECT jsonb_array_elements_text(${JSON.stringify(wordings)}::jsonb))
      AND (SELECT count(DISTINCT a.customer_id)
           FROM public.sku_aliases a
           JOIN public.customers c ON c.tenant_id = a.tenant_id AND c.id = a.customer_id AND c.memory_on
           WHERE a.tenant_id = s.tenant_id AND a.raw_text_norm = s.raw_text_norm AND a.catalog_item_id = s.catalog_item_id
             AND a.status = 'active' AND a.confirmations > 0) < ${CUSTOMERS_FOR_SHARED}`;
    await tx.$executeRaw`DELETE FROM public.sku_aliases s WHERE ${unsupported} AND s.source = 'REP_ACCEPT'`;
    // From a file of past quotes, which belongs to no customer. Only the confirmations came from customers.
    await tx.$executeRaw`UPDATE public.sku_aliases s SET confirmations = 0, updated_at = now() WHERE ${unsupported} AND s.source = 'HISTORICAL_PDF'`;
  }

  private async customer(tx: TenantTx, id: string) {
    const customer = await tx.customer.findUnique({ where: { id }, select: { memory_on: true } });
    if (!customer) throw new AppError('NOT_FOUND', 'Customer not found', HttpStatus.NOT_FOUND);
    return customer;
  }

  private log(tx: TenantTx, actor: Actor, customerId: string, action: string, after?: object) {
    return this.audit.log(tx, { tenantId: actor.tenantId, actorType: 'user', actorId: actor.userId, action, entity: 'customer', entityId: customerId, after });
  }
}
