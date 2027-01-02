import { Injectable } from '@nestjs/common';
import { isSetupStep, SETUP_WORDS } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { localTime } from '../../common/local-time.js';
import { planEnded } from '../billing/plan.service.js';
import { systemMail } from '../mail/system-mail.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { onboardingOf } from '../workspace/example.js';
import { setupSteps } from './setup-steps.js';

const DAY = 86_400_000;
/** Days after the workspace was opened. There are no others: whoever has not gone on by then gets a call, not a third email. */
const AFTER_DAYS = [2, 7];
const TOO_LATE_DAYS = 30;
/** Between the two, also when the first one went out late. */
const APART_DAYS = 4;

/** Tells the admins of a new workspace which step comes next, while the setup is not finished. */
@Injectable()
export class SetupReminders {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly mail: SystemMailService,
  ) {}

  async runFor(tenantId: string, now = new Date()): Promise<void> {
    if (!this.mail.configured) return;
    const found = await this.tenancy.withTenant(tenantId, async (tx) => {
      const settings = await tx.tenantSettings.findFirst({ select: { created_at: true, timezone: true } });
      const { remindersOff, remindersSent = 0, remindedAt } = await onboardingOf(tx);
      const age = settings ? (now.getTime() - settings.created_at.getTime()) / DAY : 0;
      const due = AFTER_DAYS[remindersSent];
      if (!settings || remindersOff || due === undefined || age < due || age > TOO_LATE_DAYS) return null;
      if (remindedAt && now.getTime() - Date.parse(remindedAt) < APART_DAYS * DAY) return null;
      const { hour, weekend } = localTime(now, settings.timezone);
      if (weekend || hour < 9 || hour > 16 || (await planEnded(tx))) return null;
      const steps = (await setupSteps(tx)).filter((s) => isSetupStep(s.id));
      const next = steps.find((s) => !s.done && !s.skipped);
      if (!next) return null;
      const people = await tx.user.findMany({ where: { status: 'active', role: 'admin' }, select: { email: true, name: true, preferences: true } });
      const wanted = people.filter((p) => (p.preferences as Record<string, unknown> | null)?.emailAlerts !== false);
      if (wanted.length === 0) return null;
      // Whoever counts it sends it, so two servers never both do.
      const claimed = await tx.$executeRaw`
        UPDATE public.tenant_settings SET onboarding = onboarding || ${JSON.stringify({ remindersSent: remindersSent + 1, remindedAt: now.toISOString() })}::jsonb
        WHERE coalesce((onboarding->>'remindersSent')::int, 0) = ${remindersSent}`;
      return claimed ? { people: wanted, next: next.id, done: steps.filter((s) => s.done || s.skipped).length, all: steps.length } : null;
    });
    if (!found) return;
    const step = SETUP_WORDS[found.next];
    for (const p of found.people) {
      await this.mail.send(
        p.email,
        `Your next step in Counterdesk: ${step.title}`,
        systemMail({
          title: `Next step: ${step.title}`,
          lines: [`Hello ${p.name}, ${found.done} of ${found.all} setup steps are done.`, step.why, `It takes about ${step.takes}.`],
          button: { label: 'Go on with the setup', url: `${getConfig().WEB_BASE_URL.replace(/\/$/, '')}/onboarding` },
          after: 'We send this twice at most. You can turn it off at the end of the Setup page.',
        }),
        { isNotice: true },
      );
    }
  }
}
