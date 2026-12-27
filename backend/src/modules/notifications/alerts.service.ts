import { Injectable } from '@nestjs/common';
import { describeNotice, type NoticePayload } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { systemMail } from '../mail/system-mail.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

const MINUTE = 60_000;
/** Someone working in the app has seen it by then. */
const WAIT_MINUTES = 10;
/** At most one email an hour for each person. */
const GAP_MINUTES = 60;
const TOO_OLD_MINUTES = 24 * 60;
const SHOWN = 10;
/** What belongs to nobody yet and cannot wait. New requests are not among them: a busy inbox would never stop mailing. */
const URGENT_FOR_ALL = ['buyer.accepted', 'buyer.question', 'rfq.failed', 'intake.failed'];

/** Emails people about alerts they have not looked at in the app. */
@Injectable()
export class AlertsService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly mail: SystemMailService,
  ) {}

  async runFor(tenantId: string, now = new Date()): Promise<void> {
    if (!this.mail.configured) return;
    const ago = (minutes: number) => new Date(now.getTime() - minutes * MINUTE);
    const mails = await this.tenancy.withTenant(tenantId, async (tx) => {
      const waiting = await tx.notification.findMany({
        where: { read_at: null, emailed_at: null, created_at: { gt: ago(TOO_OLD_MINUTES), lte: ago(WAIT_MINUTES) } },
        orderBy: { created_at: 'asc' },
      });
      if (!waiting.length) return [];
      const people = (await tx.user.findMany({ where: { status: 'active' }, select: { id: true, name: true, email: true, role: true, preferences: true } })).filter(
        (p) => (p.preferences as Record<string, unknown>).emailAlerts !== false,
      );
      const recent = await tx.notification.findMany({ where: { emailed_at: { gt: ago(GAP_MINUTES) } }, select: { user_id: true }, distinct: ['user_id'] });
      const resting = new Set(recent.map((r) => r.user_id));
      const known = new Set(people.map((p) => p.id));
      const wanted = waiting.filter((n) => !resting.has(n.user_id) && (n.user_id ? known.has(n.user_id) : URGENT_FOR_ALL.includes(n.kind)));
      // Whoever marks a row mails it, so two servers never both do.
      const claimed = new Set(
        (
          await tx.$queryRaw<Array<{ id: string }>>`
            UPDATE public.notifications SET emailed_at = ${now} WHERE id = ANY(${wanted.map((n) => n.id)}::uuid[]) AND emailed_at IS NULL RETURNING id
          `
        ).map((r) => r.id),
      );
      const news = wanted.filter((n) => claimed.has(n.id));
      return people.flatMap((p) => {
        const mine = news.filter((n) => n.user_id === p.id || (n.user_id === null && (p.role === 'admin' || p.role === 'manager')));
        return mine.length ? [{ to: p.email, name: p.name, notices: mine.map((n) => describeNotice(n.kind, n.payload as NoticePayload)) }] : [];
      });
    });
    for (const m of mails) await this.mail.send(m.to, ...this.message(m.name, m.notices), { isNotice: true });
  }

  private message(name: string, notices: Array<ReturnType<typeof describeNotice>>): [string, ReturnType<typeof systemMail>] {
    const title = notices.length === 1 ? notices[0]!.title : `${notices.length} things are waiting for you`;
    const web = getConfig().WEB_BASE_URL.replace(/\/$/, '');
    const more = notices.length - SHOWN;
    return [
      title,
      systemMail({
        title,
        lines: [
          `Hello ${name},`,
          ...notices.slice(0, SHOWN).map((n) => (n.detail ? `${n.title}: ${n.detail}` : n.title)),
          ...(more > 0 ? [`And ${more} more.`] : []),
        ],
        button: { label: 'Open Counterdesk', url: `${web}${notices.length === 1 ? notices[0]!.to : '/today'}` },
        after: 'You get this when something waits for more than ten minutes, once an hour at most. You can turn it off under Your account.',
      }),
    ];
  }
}
