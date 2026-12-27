import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  hasPermission, inCurrency, limitProblem, limitsOf, MONEY_KINDS, MONEY_WORDS, type MoneyKind, type MoneyLimits, type MoneyProof, ROLE_PERMISSIONS, type StoredLimits, type UserRole, whatChanged,
} from '@cd/contracts';
import { AppError } from '../../common/errors.js';
import { logJson } from '../../common/logger.js';
import { csvCell } from '../admin/exports.service.js';
import { AuditService } from '../audit/audit.service.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { type Coverage, ErpDocumentsService, isStillReading } from '../erp/erp-documents.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { assertCanOwn, canOwn, namesOf } from '../workspace/ownership.js';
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
  assignedTo: { id: string; name: string } | null;
}

interface Wanted {
  kind?: MoneyKind;
  status: FindingStatus;
  limit?: number;
  offset?: number;
  /** Only what this person has been given. */
  assignedTo?: string;
}

/** Whose exceptions somebody may see: everybody's, or only the ones they have been given. */
const onlyOf = (who: AuthenticatedSession) => (hasPermission(who.role, 'money:view') ? undefined : who.userId);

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

/** The checks write amounts with a dollar sign. */
const sayIn = (proof: MoneyProof, currency: string | undefined): MoneyProof => ({ ...proof, title: inCurrency(proof.title, currency), detail: inCurrency(proof.detail, currency) });

@Injectable()
export class MoneyService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly documents: ErpDocumentsService,
    private readonly audit: AuditService,
  ) {}

  /** Runs every check that has what it needs, and keeps what people decided about earlier findings. */
  async check(tenantId: string, now = new Date()): Promise<void> {
    const isNews = await this.run(tenantId, MONEY_KINDS, now);
    if (isNews) await this.tenancy.withTenant(tenantId, (tx) => tellManagers(tx, tenantId, now));
  }

  /** True when something was found that was not there before. */
  private async run(tenantId: string, kinds: readonly MoneyKind[], now: Date): Promise<boolean> {
    const coverage = await this.documents.coverage(tenantId, now);
    const { readingId } = coverage;
    if (!coverage.on || !readingId) return false;
    const today = now.toISOString().slice(0, 10);
    let isNews = false;
    for (const kind of kinds) {
      const cannotRun = whyNot(kind, coverage) !== null;
      try {
        const isNew = await this.tenancy.withTenant(
          tenantId,
          async (tx) => {
            // Turned off meanwhile: an empty copy would look like a shelf nobody buys from.
            if (!(await isStillReading(tx, readingId))) return false;
            // Right after the first copy the database knows nothing about the tables yet and would go through them row by row.
            await tx.$executeRaw`SET LOCAL enable_nestloop = off`;
            await tx.$executeRaw`SET LOCAL statement_timeout = '100s'`;
            // The limits are read once nobody else is at this report, so whoever ends last has the ones that hold.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${tenantId}/${kind}`}, 0))`;
            const limits = limitsOf(kind, await storedLimits(tx));
            if (!limits.on) return this.store(tx, tenantId, kind, []);
            return cannotRun ? false : this.store(tx, tenantId, kind, await CHECKS[kind](tx, today, limits));
          },
          { timeoutMs: 120_000 },
        );
        isNews ||= isNew;
        await this.noteFailure(tenantId, kind, null);
      } catch (err) {
        await this.noteFailure(tenantId, kind, now);
        logJson('error', 'A money check failed', { tenantId, kind, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return isNews;
  }

  /** A report that could not be finished must not look like one that found nothing. */
  private async noteFailure(tenantId: string, kind: MoneyKind, at: Date | null): Promise<void> {
    await this.tenancy.withTenant(tenantId, (tx) =>
      at
        ? tx.$executeRaw`UPDATE public.tenant_settings SET exception_failures = exception_failures || jsonb_build_object(${kind}::text, ${at.toISOString()}::text)`
        : tx.$executeRaw`UPDATE public.tenant_settings SET exception_failures = exception_failures - ${kind}::text WHERE exception_failures ? ${kind}::text`,
    );
  }

  private async store(tx: TenantTx, tenantId: string, kind: MoneyKind, all: Found[]): Promise<boolean> {
    const saved = await tx.$queryRaw<Array<{ is_new: boolean }>>`
      INSERT INTO public.money_findings AS f (tenant_id, kind, fingerprint, amount, happened_on, proof)
      SELECT ${tenantId}::uuid, ${kind}, x.fingerprint, x.amount, x."happenedOn", x.proof
      FROM jsonb_to_recordset(${JSON.stringify(all)}::jsonb) AS x(fingerprint text, amount numeric, "happenedOn" date, proof jsonb)
      ON CONFLICT (tenant_id, kind, fingerprint) DO UPDATE SET
        amount = excluded.amount, happened_on = excluded.happened_on, proof = excluded.proof, last_seen = now(),
        -- Put right once and happened again is a new matter. What someone called fine stays so.
        status = CASE WHEN f.status = 'gone' OR (f.status = 'done' AND excluded.happened_on > f.settled_at::date) THEN 'open' ELSE f.status END,
        -- What comes back goes to whoever had it, unless they have left.
        assigned_to = CASE WHEN f.status = 'open' THEN f.assigned_to
          ELSE (SELECT u.id FROM public.users u WHERE u.id = f.assigned_to AND u.status = 'active' AND u.role <> 'readonly') END
      RETURNING xmax = 0 AS is_new`;
    await tx.$executeRaw`
      UPDATE public.money_findings SET status = 'gone', last_seen = now()
      WHERE kind = ${kind} AND status = 'open' AND fingerprint <> ALL(${all.map((f) => f.fingerprint)}::text[])`;
    return saved.some((s) => s.is_new);
  }

  async overview(tenantId: string, userId: string | null = null) {
    const coverage = await this.documents.coverage(tenantId);
    const { counts, stored, failures } = await this.tenancy.withTenant(tenantId, async (tx) => ({
      counts: await tx.$queryRaw<Array<{ kind: MoneyKind; status: FindingStatus; is_mine: boolean; n: number; amount: number }>>`
        SELECT kind, status, assigned_to IS NOT DISTINCT FROM ${userId}::uuid AS is_mine, count(*)::int AS n, sum(amount)::float8 AS amount
        FROM public.money_findings WHERE status <> 'gone' GROUP BY 1, 2, 3`,
      stored: await storedLimits(tx),
      failures: ((await tx.tenantSettings.findFirst({ select: { exception_failures: true } }))?.exception_failures ?? {}) as Partial<Record<MoneyKind, string>>,
    }));
    const of = (kind: MoneyKind, status: FindingStatus, onlyMine = false) => {
      const some = counts.filter((x) => x.kind === kind && x.status === status && (x.is_mine || !onlyMine));
      return { count: some.reduce((n, c) => n + c.n, 0), amount: some.reduce((n, c) => n + c.amount, 0).toFixed(2) };
    };
    return {
      coverage,
      checks: MONEY_KINDS.map((kind) => ({
        kind,
        whyNot: coverage.on ? whyNot(kind, coverage) : null,
        failedAt: failures[kind] ?? null,
        limits: limitsOf(kind, stored),
        open: of(kind, 'open'),
        mine: userId ? of(kind, 'open', true) : { count: 0, amount: '0.00' },
        done: of(kind, 'done'),
        dismissed: of(kind, 'dismissed'),
      })),
    };
  }

  /** The overview for one person. Whoever may not see the reports gets the exceptions they were given and nothing about the rest. */
  async overviewFor(who: AuthenticatedSession) {
    const all = await this.overview(who.tenantId, who.userId);
    if (!onlyOf(who)) return all;
    const own = await this.tenancy.withTenant(who.tenantId, (tx) =>
      tx.moneyFinding.groupBy({ by: ['kind', 'status'], where: { assigned_to: who.userId, status: { not: 'gone' } }, _count: true, _sum: { amount: true } }),
    );
    const of = (kind: MoneyKind, status: FindingStatus) => {
      const c = own.find((x) => x.kind === kind && x.status === status);
      return { count: c?._count ?? 0, amount: Number(c?._sum.amount ?? 0).toFixed(2) };
    };
    return {
      coverage: { on: all.coverage.on, provider: null, kinds: [], readAt: null, readingId: null },
      checks: all.checks.map((c) => ({ ...c, whyNot: null, open: of(c.kind, 'open'), mine: of(c.kind, 'open'), done: of(c.kind, 'done'), dismissed: of(c.kind, 'dismissed') })),
    };
  }

  /** Saves the limits of one report and applies them at once. */
  async setLimits(who: AuthenticatedSession, kind: MoneyKind, limits: MoneyLimits): Promise<void> {
    const problem = limitProblem(kind, limits);
    if (problem) throw new AppError('VALIDATION_FAILED', problem, HttpStatus.BAD_REQUEST);
    await this.tenancy.withTenant(who.tenantId, async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM public.tenant_settings FOR UPDATE`;
      const { [kind]: _, ...rest } = await storedLimits(tx);
      const before = limitsOf(kind, await storedLimits(tx));
      const changed = whatChanged(kind, limits);
      await tx.tenantSettings.updateMany({ data: { exception_limits: (changed ? { ...rest, [kind]: changed } : rest) as object } });
      await this.audit.log(tx, { tenantId: who.tenantId, actorType: 'user', actorId: who.userId, action: 'money.limits', entity: 'tenant_settings', entityId: who.tenantId, before: { kind, ...before }, after: { kind, ...limits } });
    });
    await this.run(who.tenantId, [kind], new Date());
  }

  /** Gives one exception, or every open one of a report, to somebody or to nobody, and tells them. */
  async assign(who: AuthenticatedSession, what: { id: string } | { kind: MoneyKind }, to: string | null): Promise<void> {
    await this.tenancy.withTenant(who.tenantId, async (tx) => {
      await assertCanOwn(tx, to);
      if ('id' in what && !(await tx.moneyFinding.count({ where: { id: what.id, status: { not: 'gone' } } }))) throw notInReport();
      // One statement for all of them: a report can hold tens of thousands.
      const which = 'id' in what ? Prisma.sql`id = ${what.id}::uuid AND status <> 'gone'` : Prisma.sql`kind = ${what.kind} AND status = 'open'`;
      const moved = await tx.$queryRaw<Array<{ kind: MoneyKind; title: string }>>`
        UPDATE public.money_findings SET assigned_to = ${to}::uuid, assigned_at = ${to ? new Date() : null}::timestamptz
        WHERE ${which} AND assigned_to IS DISTINCT FROM ${to}::uuid RETURNING kind, proof ->> 'title' AS title`;
      if (moved.length === 0) return;
      const { kind, title } = moved[0]!;
      const about = moved.length === 1 ? title : MONEY_WORDS[kind].name;
      await this.audit.log(tx, {
        tenantId: who.tenantId, actorType: 'user', actorId: who.userId, action: 'money.assigned', entity: 'money_finding', entityId: 'id' in what ? what.id : who.tenantId,
        after: { to, count: moved.length, kind, about },
      });
      if (!to || to === who.userId) return;
      await tx.notification.create({ data: { tenant_id: who.tenantId, user_id: to, kind: 'money.assigned', payload: { by: who.name, count: moved.length, about } } });
    });
  }

  /** One report as a spreadsheet, for whoever works through it outside the app. */
  async csv(tenantId: string, kind: MoneyKind, status: FindingStatus, assignedTo?: string): Promise<string> {
    const items: Finding[] = [];
    for (;;) {
      const page = await this.list(tenantId, { kind, status, assignedTo, limit: MOST_LISTED, offset: items.length });
      items.push(...page.items);
      if (page.items.length < MOST_LISTED) break;
    }
    const rows = items.map((f) => [MONEY_WORDS[kind].name, f.proof.title, f.proof.detail, f.happenedOn, Number(f.amount).toFixed(2), f.assignedTo?.name ?? null, f.note, f.settledBy, f.settledAt?.slice(0, 10) ?? null]);
    return [['Report', 'Exception', 'Details', 'Date', 'Amount', 'Assigned to', 'Note', 'Reviewed by', 'Reviewed on'], ...rows].map((r) => r.map(csvCell).join(',')).join('\n');
  }

  /** The biggest first. */
  async list(tenantId: string, q: Wanted): Promise<{ items: Finding[]; total: number }> {
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const where = { status: q.status, ...(q.kind ? { kind: q.kind } : {}), ...(q.assignedTo ? { assigned_to: q.assignedTo } : {}) };
      const [rows, total] = [
        await tx.moneyFinding.findMany({ where, orderBy: [{ amount: 'desc' }, { id: 'asc' }], take: Math.min(q.limit ?? 50, MOST_LISTED), skip: q.offset ?? 0 }),
        await tx.moneyFinding.count({ where }),
      ];
      const names = await namesOf(tx, rows.flatMap((r) => [r.settled_by, r.assigned_to]));
      const settings = await tx.tenantSettings.findFirst({ select: { currency: true } });
      return {
        total,
        items: rows.map((r) => ({
          id: r.id,
          kind: r.kind as MoneyKind,
          status: r.status as FindingStatus,
          amount: r.amount.toString(),
          happenedOn: r.happened_on.toISOString().slice(0, 10),
          firstSeen: r.first_seen.toISOString(),
          proof: sayIn(r.proof as unknown as MoneyProof, settings?.currency),
          note: r.note,
          settledBy: names.get(r.settled_by ?? '') ?? null,
          settledAt: r.settled_at?.toISOString() ?? null,
          assignedTo: r.assigned_to ? { id: r.assigned_to, name: names.get(r.assigned_to) ?? 'A former user' } : null,
        })),
      };
    });
  }

  /** What a person decided. `open` takes it back. */
  async settle(who: AuthenticatedSession, p: Omit<Settling, 'tenantId' | 'userId'>): Promise<void> {
    await this.tenancy.withTenant(who.tenantId, async (tx) => {
      const own = onlyOf(who);
      // What belongs to a colleague reads the same as what is not there.
      if (own && !(await tx.moneyFinding.count({ where: { id: p.id, assigned_to: own } }))) throw notInReport();
      await this.settleIn(tx, { ...p, tenantId: who.tenantId, userId: who.userId });
    });
  }

  async settleIn(tx: TenantTx, p: Settling): Promise<void> {
    const before = await tx.moneyFinding.findFirst({ where: { id: p.id } });
    if (!before || before.status === 'gone') throw notInReport();
    await tx.moneyFinding.update({
      where: { id: p.id },
      data: {
        status: p.status,
        note: p.status === 'open' ? null : (p.note ?? null),
        settled_by: p.status === 'open' ? null : p.userId,
        settled_at: p.status === 'open' ? null : new Date(),
        // Nobody waits for somebody who has left.
        ...(p.status === 'open' && before.assigned_to && !(await canOwn(tx, before.assigned_to)) ? { assigned_to: null, assigned_at: null } : {}),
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

const notInReport = () => new AppError('NOT_FOUND', 'This exception is not in the report any more. Reload the page.', HttpStatus.NOT_FOUND);

async function storedLimits(tx: TenantTx): Promise<StoredLimits> {
  return ((await tx.tenantSettings.findFirst({ select: { exception_limits: true } }))?.exception_limits ?? {}) as StoredLimits;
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
