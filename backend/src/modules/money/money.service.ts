import { HttpStatus, Injectable } from '@nestjs/common';
import { MONEY_KINDS, MONEY_WORDS, type MoneyKind, type MoneyProof, ROLE_PERMISSIONS, type UserRole } from '@cd/contracts';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { csvCell } from '../admin/exports.service.js';
import { AuditService } from '../audit/audit.service.js';
import { type Coverage, ErpDocumentsService, isStillReading } from '../erp/erp-documents.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { CHECKS, type Found } from './checks.js';

const NEWS_EVERY_DAYS = 7;
const MOST_LISTED = 200;

export type FindingStatus = 'open' | 'done' | 'dismissed' | 'gone';
export interface Finding {
  id: string;
  kind: MoneyKind;
  status: FindingStatus;
  amount: string;
  happenedOn: string;
  firstSeen: string;
  proof: MoneyProof;
  note: string | null;
  settledBy: string | null;
  settledAt: string | null;
}

/** Why a check cannot say anything yet, in words for the person looking. Null when it can. */
export function whyNot(kind: MoneyKind, coverage: Pick<Coverage, 'provider' | 'kinds'>): string | null {
  const words = MONEY_WORDS[kind];
  if (kind === 'DELIVERED_NOT_BILLED' && coverage.provider === 'QBD_CONDUCTOR') return 'QuickBooks Desktop does not record shipped quantities.';
  const needed = coverage.kinds.filter((k) => words.needs.includes(k.kind));
  const hidden = needed.find((k) => k.unavailable);
  if (hidden) return `${hidden.unavailable}.`;
  if (needed.some((k) => (words.needsAll ? !k.isComplete : k.readBackTo === null))) return 'Still importing records.';
  const empty = needed.find((k) => k.count === 0 && k.isComplete);
  if (empty) return `No ${RECORDS[empty.kind]} are visible to the ERP user Counterdesk connects with.`;
  return null;
}

const RECORDS: Record<Coverage['kinds'][number]['kind'], string> = {
  INVOICE: 'invoices', CREDIT_MEMO: 'credit memos', BILL: 'supplier bills', VENDOR_CREDIT: 'supplier credits', PURCHASE_ORDER: 'purchase orders', SALES_ORDER: 'sales orders',
};

interface Settling {
  tenantId: string;
  userId: string;
  id: string;
  status: 'open' | 'done' | 'dismissed';
  note?: string | null;
}

@Injectable()
export class MoneyService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly documents: ErpDocumentsService,
    private readonly audit: AuditService,
  ) {}

  /** Runs every check that has what it needs, and keeps what people decided about earlier findings. */
  async check(tenantId: string, now = new Date()): Promise<void> {
    const coverage = await this.documents.coverage(tenantId, now);
    const { readingId } = coverage;
    if (!coverage.on || !readingId) return;
    const today = now.toISOString().slice(0, 10);
    let isNews = false;
    for (const kind of MONEY_KINDS) {
      if (whyNot(kind, coverage)) continue;
      try {
        const isNew = await this.tenancy.withTenant(
          tenantId,
          async (tx) => {
            // Turned off meanwhile: an empty copy would look like a shelf nobody buys from.
            if (!(await isStillReading(tx, readingId))) return false;
            // Right after the first copy the database knows nothing about the tables yet and would go through them row by row.
            await tx.$executeRaw`SET LOCAL enable_nestloop = off`;
            await tx.$executeRaw`SET LOCAL statement_timeout = '100s'`;
            return this.store(tx, tenantId, kind, await CHECKS[kind](tx, today));
          },
          { timeoutMs: 120_000 },
        );
        isNews ||= isNew;
      } catch (err) {
        logJson('error', 'A money check failed', { tenantId, kind, err: err instanceof Error ? err.message : String(err) });
      }
    }
    if (isNews) await this.tenancy.withTenant(tenantId, (tx) => tellManagers(tx, tenantId, now));
  }

  /** True when something was found that was not there before. */
  private async store(tx: TenantTx, tenantId: string, kind: MoneyKind, all: Found[]): Promise<boolean> {
    const saved = await tx.$queryRaw<Array<{ is_new: boolean }>>`
      INSERT INTO public.money_findings AS f (tenant_id, kind, fingerprint, amount, happened_on, proof)
      SELECT ${tenantId}::uuid, ${kind}, x.fingerprint, x.amount, x."happenedOn", x.proof
      FROM jsonb_to_recordset(${JSON.stringify(all)}::jsonb) AS x(fingerprint text, amount numeric, "happenedOn" date, proof jsonb)
      ON CONFLICT (tenant_id, kind, fingerprint) DO UPDATE SET
        amount = excluded.amount, happened_on = excluded.happened_on, proof = excluded.proof, last_seen = now(),
        -- Put right once and happened again is a new matter. What someone called fine stays so.
        status = CASE WHEN f.status = 'gone' OR (f.status = 'done' AND excluded.happened_on > f.settled_at::date) THEN 'open' ELSE f.status END
      RETURNING xmax = 0 AS is_new`;
    await tx.$executeRaw`
      UPDATE public.money_findings SET status = 'gone', last_seen = now()
      WHERE kind = ${kind} AND status = 'open' AND fingerprint <> ALL(${all.map((f) => f.fingerprint)}::text[])`;
    return saved.some((s) => s.is_new);
  }

  async overview(tenantId: string) {
    const coverage = await this.documents.coverage(tenantId);
    const counts = await this.tenancy.withTenant(tenantId, (tx) =>
      tx.$queryRaw<Array<{ kind: MoneyKind; status: FindingStatus; n: number; amount: string }>>`
        SELECT kind, status, count(*)::int AS n, sum(amount)::text AS amount FROM public.money_findings WHERE status <> 'gone' GROUP BY 1, 2`,
    );
    const of = (kind: MoneyKind, status: FindingStatus) => {
      const c = counts.find((x) => x.kind === kind && x.status === status);
      return { count: c?.n ?? 0, amount: c?.amount ?? '0' };
    };
    return {
      coverage,
      checks: MONEY_KINDS.map((kind) => ({ kind, whyNot: coverage.on ? whyNot(kind, coverage) : null, open: of(kind, 'open'), done: of(kind, 'done'), dismissed: of(kind, 'dismissed') })),
    };
  }

  /** One report as a spreadsheet, for whoever works through it outside the app. */
  async csv(tenantId: string, kind: MoneyKind, status: FindingStatus): Promise<string> {
    const items: Finding[] = [];
    for (;;) {
      const page = await this.list(tenantId, { kind, status, limit: MOST_LISTED, offset: items.length });
      items.push(...page.items);
      if (page.items.length < MOST_LISTED) break;
    }
    const rows = items.map((f) => [MONEY_WORDS[kind].name, f.proof.title, f.proof.detail, f.happenedOn, Number(f.amount).toFixed(2), f.note, f.settledBy, f.settledAt?.slice(0, 10) ?? null]);
    return [['Report', 'Exception', 'Details', 'Date', 'Amount', 'Note', 'Reviewed by', 'Reviewed on'], ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
  }

  /** The biggest first. */
  async list(tenantId: string, q: { kind?: MoneyKind; status: FindingStatus; limit?: number; offset?: number }): Promise<{ items: Finding[]; total: number }> {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const where = { status: q.status, ...(q.kind ? { kind: q.kind } : {}) };
      const [rows, total] = [
        await tx.moneyFinding.findMany({ where, orderBy: [{ amount: 'desc' }, { id: 'asc' }], take: Math.min(q.limit ?? 50, MOST_LISTED), skip: q.offset ?? 0 }),
        await tx.moneyFinding.count({ where }),
      ];
      const people = await tx.user.findMany({ where: { id: { in: rows.flatMap((r) => r.settled_by ?? []) } }, select: { id: true, name: true } });
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          kind: r.kind as MoneyKind,
          status: r.status as FindingStatus,
          amount: r.amount.toString(),
          happenedOn: r.happened_on.toISOString().slice(0, 10),
          firstSeen: r.first_seen.toISOString(),
          proof: r.proof as unknown as MoneyProof,
          note: r.note,
          settledBy: people.find((p) => p.id === r.settled_by)?.name ?? null,
          settledAt: r.settled_at?.toISOString() ?? null,
        })),
      };
    });
  }

  /** What a person decided. `open` takes it back. */
  async settle(p: Settling): Promise<void> {
    await this.tenancy.withTenant(p.tenantId, (tx) => this.settleIn(tx, p));
  }

  async settleIn(tx: TenantTx, p: Settling): Promise<void> {
    const before = await tx.moneyFinding.findFirst({ where: { id: p.id } });
    if (!before) throw new AppError('NOT_FOUND', 'This is not there any more', HttpStatus.NOT_FOUND);
    if (before.status === 'gone') throw new AppError('INVALID_TRANSITION', 'This was put right in the ERP already', HttpStatus.CONFLICT);
    await tx.moneyFinding.update({
      where: { id: p.id },
      data: {
        status: p.status,
        note: p.status === 'open' ? null : (p.note ?? null),
        settled_by: p.status === 'open' ? null : p.userId,
        settled_at: p.status === 'open' ? null : new Date(),
      },
    });
    await this.audit.log(tx, {
      tenantId: p.tenantId, actorType: 'user', actorId: p.userId, action: 'money.settled', entity: 'money_finding', entityId: p.id,
      before: { status: before.status }, after: { status: p.status, kind: before.kind, title: (before.proof as unknown as MoneyProof).title, note: p.note ?? null },
    });
  }

  async turn(tenantId: string, userId: string, on: boolean): Promise<void> {
    await this.documents.turn(tenantId, on, (tx) =>
      this.audit.log(tx, { tenantId, actorType: 'user', actorId: userId, action: on ? 'money.turned_on' : 'money.turned_off', entity: 'tenant_settings', entityId: tenantId }),
    );
  }
}

/** At most once a week: whoever wants to know more often has the page. */
async function tellManagers(tx: TenantTx, tenantId: string, now: Date): Promise<void> {
  const since = new Date(now.getTime() - NEWS_EVERY_DAYS * 86_400_000);
  if (await tx.notification.findFirst({ where: { kind: 'money.found', created_at: { gt: since } }, select: { id: true } })) return;
  const count = await tx.moneyFinding.count({ where: { status: 'open' } });
  if (count === 0) return;
  const roles = (Object.keys(ROLE_PERMISSIONS) as UserRole[]).filter((r) => ROLE_PERMISSIONS[r].includes('money:view'));
  const people = await tx.user.findMany({ where: { role: { in: roles }, status: 'active' }, select: { id: true } });
  await tx.notification.createMany({ data: people.map((u) => ({ tenant_id: tenantId, user_id: u.id, kind: 'money.found', payload: { count } })) });
}
