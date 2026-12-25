import { Injectable } from '@nestjs/common';
import { PLANS, type PlanId } from '@cd/contracts';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { describePlan } from './plan.service.js';

/** Tells the admins of a workspace, once for each step, that their plan is about to end or is used up. */
@Injectable()
export class PlanNoticesService {
  constructor(private readonly tenancy: TenancyService) {}

  async runFor(tenantId: string): Promise<void> {
    await this.tenancy.withTenant(tenantId, async (tx) => {
      const p = await describePlan(tx);
      const month = p.plan === 'pilot' ? 'pilot' : new Date().toISOString().slice(0, 7);
      const facts = { plan: p.name, pilot: p.plan === 'pilot', endsAt: p.endsAt, locksAt: p.locksAt, used: p.used, included: p.included, extra: PLANS[p.plan as PlanId]?.extra ?? 0 };
      const news = [
        // The same step of the same end is told once. A plan that got a new end can be told about again.
        ...(p.state === 'running' ? [] : [{ kind: `plan.${p.state}`, once: `${p.state}:${p.locksAt?.toISOString() ?? ''}` }]),
        ...(p.used >= p.included ? [{ kind: 'plan.used_up', once: month }] : p.used >= p.included * 0.8 ? [{ kind: 'plan.nearly_full', once: month }] : []),
      ];
      if (!news.length) return;
      const admins = await tx.user.findMany({ where: { role: 'admin', status: 'active' }, select: { id: true } });
      for (const n of news) {
        if (await tx.notification.count({ where: { kind: n.kind, payload: { path: ['once'], equals: n.once } } })) continue;
        await tx.notification.createMany({
          data: admins.map((a) => ({ tenant_id: tenantId, user_id: a.id, kind: n.kind, payload: JSON.parse(JSON.stringify({ ...facts, once: n.once })) as object })),
        });
      }
    });
  }
}
