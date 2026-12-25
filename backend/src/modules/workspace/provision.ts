import crypto from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import { getConfig } from '../../common/config.js';
import { AuthService } from '../auth/auth.service.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

export interface NewWorkspace {
  name: string;
  adminName: string;
  adminEmail: string;
  /** Where the customer's buyers write today. Its mail server redirects that to the intake address. */
  buyerAddress: string;
  pack?: string;
  timezone?: string;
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
  if (await platform.lookupLogin(email)) throw new Error(`${email} already signs in to a workspace`);

  const base = p.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'workspace';
  const taken = new Set((await platform.listActiveTenants()).map((t) => t.slug));
  const slug = taken.has(base) ? `${base}-${crypto.randomBytes(2).toString('hex')}` : base;
  const [tenantId, userId, mailboxId] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
  const intakeAddress = newIntakeAddress(slug);

  await platform.createTenant({ id: tenantId, slug, name: p.name });
  await tenancy.withTenant(tenantId, async (tx) => {
    await tx.tenantSettings.create({
      data: {
        tenant_id: tenantId,
        vertical_pack: p.pack ?? 'fasteners',
        branding: { companyName: p.name },
        ...(p.timezone ? { timezone: p.timezone } : {}),
      },
    });
    await tx.user.create({ data: { id: userId, tenant_id: tenantId, name: p.adminName, email, role: 'admin', status: 'invited' } });
    await tx.mailbox.create({
      data: {
        id: mailboxId,
        tenant_id: tenantId,
        kind: 'redirect',
        display_address: p.buyerAddress.trim().toLowerCase(),
        intake_address: intakeAddress,
      },
    });
  });
  await platform.createIdentity(userId, tenantId, email, null);
  await platform.registerIntakeRoute(intakeAddress, tenantId, mailboxId, true);

  const link = await auth.issuePasswordLink(tenantId, userId, userId);
  const emailed = await app.get(SystemMailService).invite(email, { name: p.adminName, workspace: p.name, role: 'admin', ...link });
  return { tenantId, slug, intakeAddress, passwordLink: link.url, linkExpiresAt: link.expiresAt, emailed };
}
