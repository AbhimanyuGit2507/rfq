import { DEFAULT_PACK } from '@cd/vertical-packs';
import crypto from 'node:crypto';
import { PLANS, type PlanId } from '@cd/contracts';
import { HttpStatus, type INestApplicationContext } from '@nestjs/common';
import { getConfig } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { AuthService } from '../auth/auth.service.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

export interface NewWorkspace {
  name: string;
  adminName: string;
  adminEmail: string;
  /** Where the customer's buyers write today. Without it, the customer says so in the setup and gets the intake address there. */
  buyerAddress?: string;
  pack?: string;
  timezone?: string;
  /** A pilot unless said otherwise. It starts today. */
  plan?: PlanId;
}

export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    // "+05:00" is accepted there too, and knows no summer time.
    return /^[A-Za-z]/.test(name);
  } catch {
    return false;
  }
}

export function newIntakeAddress(slug: string): string {
  return `${slug}-${crypto.randomBytes(3).toString('hex')}@${getConfig().INTAKE_DOMAIN}`;
}

/** Everything a new customer needs before the first sign-in: settings, a first admin and an address for their mail. */
export async function provisionWorkspace(app: Pick<INestApplicationContext, 'get'>, p: NewWorkspace) {
  const platform = app.get(PlatformService);
  const tenancy = app.get(TenancyService);
  const auth = app.get(AuthService);
  const email = p.adminEmail.trim().toLowerCase();
  if (p.timezone && !isTimeZone(p.timezone)) {
    throw new AppError('VALIDATION_FAILED', `“${p.timezone}” is not a time zone. Write it like America/Chicago`, HttpStatus.BAD_REQUEST);
  }
  if (await platform.emailTaken(email)) {
    throw new AppError('INVALID_TRANSITION', `${email} already signs in to a workspace`, HttpStatus.CONFLICT);
  }

  const base = p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'workspace';
  const slug = (await platform.slugTaken(base)) ? `${base}-${crypto.randomBytes(2).toString('hex')}` : base;
  const [tenantId, userId, mailboxId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const intakeAddress = p.buyerAddress ? newIntakeAddress(slug) : null;

  const plan = PLANS[p.plan ?? 'pilot'];
  await platform.createTenant({ id: tenantId, slug, name: p.name });
  await platform.setTenantPlan(tenantId, p.plan ?? 'pilot');
  await tenancy.withTenant(tenantId, async (tx) => {
    await tx.tenantSettings.create({
      data: {
        tenant_id: tenantId,
        vertical_pack: p.pack ?? DEFAULT_PACK,
        branding: { companyName: p.name },
        ...(p.timezone ? { timezone: p.timezone } : {}),
      },
    });
    await tx.billingSubscription.create({
      data: {
        tenant_id: tenantId,
        plan: p.plan ?? 'pilot',
        status: plan.days ? 'trialing' : 'active',
        included_units: plan.requests ?? PLANS.growth.requests!,
        monthly_price: plan.monthly,
        current_period_end: plan.days ? new Date(Date.now() + plan.days * 86_400_000) : null,
      },
    });
    await tx.user.create({ data: { id: userId, tenant_id: tenantId, name: p.adminName, email, role: 'admin', status: 'invited' } });
    if (intakeAddress) {
      await tx.mailbox.create({
        data: {
          id: mailboxId,
          tenant_id: tenantId,
          kind: 'redirect',
          display_address: p.buyerAddress!.trim().toLowerCase(),
          intake_address: intakeAddress,
        },
      });
    }
  });
  await platform.createIdentity(userId, tenantId, email, null);
  if (intakeAddress) await platform.registerIntakeRoute(intakeAddress, tenantId, mailboxId, true);

  const link = await auth.issuePasswordLink(tenantId, userId, userId);
  const emailed = await app.get(SystemMailService).invite(email, { name: p.adminName, workspace: p.name, role: 'admin', ...link });
  return { tenantId, slug, intakeAddress, passwordLink: link.url, linkExpiresAt: link.expiresAt, emailed };
}
