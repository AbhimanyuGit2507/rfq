import { Injectable } from '@nestjs/common';
import { getConfig } from '../../common/config.js';
import { planEnded } from '../billing/plan.service.js';
import { systemMail } from '../mail/system-mail.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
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
const dollars = (v: string) => Number(v).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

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
        people: await tx.user.findMany({ where: { status: 'active', role: { in: ['admin', 'manager'] } }, select: { email: true, name: true } }),
        week: await this.results.between(tx, lastWeek, now),
        before: await this.results.between(tx, new Date(lastWeek.getTime() - WEEK_MS), lastWeek),
        waiting: await tx.quotation.count({ where: { status: { in: ['draft', 'in_review', 'awaiting_approval'] } } }),
        followups: await tx.followup.count({ where: { status: 'drafted' } }),
      };
    });
    if (!found) return;
    // A week with nothing in it is not worth an email.
    if (found.week.rfqCount + found.week.approvedOrSentCount + found.waiting === 0) return;
    for (const p of found.people) await this.mail.send(p.email, 'Your quotes last week', this.body(p.name, found));
  }

  private body(name: string, r: { week: Results; before: Results; waiting: number; followups: number }) {
    const { week, before } = r;
    return systemMail({
      title: 'Your quotes last week',
      lines: [
        `Hello ${name}, here are the last seven days.`,
        `${count(week.rfqCount, 'request', 'requests')} came in (${before.rfqCount} the week before)`,
        `${count(week.approvedOrSentCount, 'quote', 'quotes')} approved or sent, worth ${dollars(week.totalSentValue)} (${dollars(before.totalSentValue)} the week before)`,
        `${count(week.wonCount, 'quote', 'quotes')} won`,
        ...(week.medianTimeToDraftMins > 0 ? [`A draft was usually ready in ${week.medianTimeToDraftMins} minutes`] : []),
        `Waiting now: ${count(r.waiting, 'quote', 'quotes')} to finish, ${count(r.followups, 'follow-up', 'follow-ups')} to send.`,
      ],
      button: { label: 'Open Counterdesk', url: `${getConfig().WEB_BASE_URL.replace(/\/$/, '')}/today` },
      after: 'An admin can turn this email off in Settings.',
    });
  }
}
