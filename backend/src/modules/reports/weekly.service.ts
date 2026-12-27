import { Injectable } from '@nestjs/common';
import { MONEY_KINDS, MONEY_WORDS, type MoneyKind } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { planEnded } from '../billing/plan.service.js';
import { systemMail } from '../mail/system-mail.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { type Results, ResultsService } from './results.service.js';

const FROM_HOUR = 8;
const WEEK_MS = 7 * 86_400_000;

/** The date, weekday and hour on the wall where the workspace is. */
function localTime(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', hourCycle: 'h23',
  }).formatToParts(now);
  const of = (type: string) => parts.find((p) => p.type === type)!.value;
  return { date: `${of('year')}-${of('month')}-${of('day')}`, monday: of('weekday').startsWith('Mon'), hour: Number(of('hour')) };
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const inMoney = (currency: string) => (v: string) => Number(v).toLocaleString('en-US', { style: 'currency', currency });

interface Exceptions {
  open: number;
  fresh: number;
  resolved: number;
  reports: Array<{ kind: MoneyKind; n: number; amount: number }>;
  assigned: Map<string, number>;
}

/** What the exception reports hold, in the order of their page. Null while they are off. */
async function exceptions(tx: TenantTx, isOn: boolean, since: Date): Promise<Exceptions | null> {
  if (!isOn) return null;
  const rows = await tx.$queryRaw<Array<{ kind: MoneyKind; assigned_to: string | null; n: number; fresh: number; amount: number }>>`
    SELECT kind, assigned_to, count(*)::int AS n, count(*) FILTER (WHERE first_seen > ${since})::int AS fresh, sum(amount)::float8 AS amount
    FROM public.money_findings WHERE status = 'open' GROUP BY 1, 2`;
  const sum = (some: typeof rows, of: 'n' | 'fresh' | 'amount') => some.reduce((all, r) => all + r[of], 0);
  const assigned = new Map<string, number>();
  for (const r of rows) if (r.assigned_to) assigned.set(r.assigned_to, (assigned.get(r.assigned_to) ?? 0) + r.n);
  return {
    open: sum(rows, 'n'),
    fresh: sum(rows, 'fresh'),
    resolved: await tx.moneyFinding.count({ where: { status: 'done', settled_at: { gt: since } } }),
    reports: MONEY_KINDS.map((kind) => rows.filter((r) => r.kind === kind)).filter((r) => r.length > 0).map((r) => ({ kind: r[0]!.kind, n: sum(r, 'n'), amount: sum(r, 'amount') })),
    assigned,
  };
}

/** Monday's email with last week's results, to managers and admins. */
@Injectable()
export class WeeklyService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly results: ResultsService,
    private readonly mail: SystemMailService,
  ) {}

  async runFor(tenantId: string, now = new Date()): Promise<void> {
    if (!this.mail.configured) return;
    const found = await this.tenancy.withTenant(tenantId, async (tx) => {
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: tenantId } });
      if (!settings?.weekly_email || (await planEnded(tx))) return null;
      const local = localTime(now, settings.timezone);
      if (!local.monday || local.hour < FROM_HOUR) return null;
      const today = new Date(`${local.date}T00:00:00Z`);
      // Whoever sets the date sends, so two servers never both do.
      const claimed = await tx.tenantSettings.updateMany({
        where: { tenant_id: tenantId, OR: [{ weekly_email_sent_on: null }, { weekly_email_sent_on: { lt: today } }] },
        data: { weekly_email_sent_on: today },
      });
      if (claimed.count === 0) return null;
      const lastWeek = new Date(now.getTime() - WEEK_MS);
      return {
        people: await tx.user.findMany({ where: { status: 'active', role: { in: ['admin', 'manager'] } }, select: { id: true, email: true, name: true } }),
        week: await this.results.between(tx, lastWeek, now),
        before: await this.results.between(tx, new Date(lastWeek.getTime() - WEEK_MS), lastWeek),
        waiting: await tx.quotation.count({ where: { status: { in: ['draft', 'in_review', 'awaiting_approval'] } } }),
        followups: await tx.followup.count({ where: { status: 'drafted' } }),
        currency: settings.currency,
        exceptions: await exceptions(tx, settings.erp_records, lastWeek),
      };
    });
    if (!found) return;
    // A week with nothing in it is not worth an email.
    if (found.week.rfqCount + found.week.approvedOrSentCount + found.waiting + (found.exceptions?.open ?? 0) === 0) return;
    for (const p of found.people) await this.mail.send(p.email, 'Your week in Counterdesk', this.body(p, found), { isNotice: true });
  }

  private body(to: { id: string; name: string }, r: { currency: string; week: Results; before: Results; waiting: number; followups: number; exceptions: Exceptions | null }) {
    const { week, before, exceptions: ex } = r;
    const money = inMoney(r.currency);
    const mine = ex?.assigned.get(to.id) ?? 0;
    return systemMail({
      title: 'Your week in Counterdesk',
      lines: [
        `Hello ${to.name}, here are the last seven days.`,
        `${count(week.rfqCount, 'request', 'requests')} came in (${before.rfqCount} the week before)`,
        `${count(week.approvedOrSentCount, 'quote', 'quotes')} approved or sent, worth ${money(week.totalSentValue)} (${money(before.totalSentValue)} the week before)`,
        `${count(week.wonCount, 'quote', 'quotes')} won`,
        ...(week.medianTimeToDraftMins > 0 ? [`A draft was usually ready in ${week.medianTimeToDraftMins} minutes`] : []),
        `Waiting now: ${count(r.waiting, 'quote', 'quotes')} to finish, ${count(r.followups, 'follow-up', 'follow-ups')} to send.`,
        ...(ex && ex.open + ex.resolved > 0
          ? [
              `${count(ex.open, 'open exception', 'open exceptions')} in your ERP records, ${ex.fresh} of them new${ex.resolved > 0 ? `, and ${ex.resolved} resolved` : ''}:`,
              ...ex.reports.map((x) => `${MONEY_WORDS[x.kind].name}: ${x.n.toLocaleString('en-US')}, ${money(String(x.amount))}`),
              ...(mine > 0 ? [`${mine} ${mine === 1 ? 'is' : 'are'} assigned to you.`] : []),
            ]
          : []),
      ],
      button: { label: 'Open Counterdesk', url: `${getConfig().WEB_BASE_URL.replace(/\/$/, '')}/today` },
      after: 'An admin can turn this email off in Settings.',
    });
  }
}
