import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { UserRole, UserRoleSchema } from '@cd/contracts';
import { getConfig } from '../../common/config.js';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { type AuthenticatedSession, AuthService } from '../auth/auth.service.js';
import { EmailBlocks } from '../mail/email-blocks.service.js';
import { systemMail } from '../mail/system-mail.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { handOver, workLoad } from '../workspace/ownership.js';

const notFound = () => new AppError('NOT_FOUND', 'User not found', HttpStatus.NOT_FOUND);
const conflict = (message: string) => new AppError('INVALID_TRANSITION', message, HttpStatus.CONFLICT);

/** dana.ruiz@acme.com is most likely Dana Ruiz. They can correct it when they join. */
export const nameFromEmail = (email: string) =>
  email
    .split('@')[0]!
    .split(/[._+-]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(' ') || email;

/** Null is Counterdesk support. */
type Actor = { tenantId: string; userId: string | null };

/** The people of one workspace: joining, changing roles, and leaving without anything being left behind. */
@Injectable()
export class PeopleService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly mail: SystemMailService,
    private readonly blocks: EmailBlocks,
  ) {}

  async list(tenantId: string) {
    const signIns = new Map((await this.platform.listSignIns(tenantId)).map((r) => [r.user_id, r]));
    return this.tenancy.withTenant(tenantId, async (tx) => {
      const load = await workLoad(tx);
      const users = await tx.user.findMany({ orderBy: { created_at: 'asc' } });
      const bounced = await this.blocks.bouncedOf(users.map((u) => u.email));
      return users.map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        role: u.role,
        status: u.status,
        last_active_at: u.last_active_at,
        /** Our mail to them came back: most likely the address has a typing error. */
        email_bounced: bounced.has(u.email),
        two_step: signIns.get(u.id)?.two_step ?? false,
        invite_expires_at: u.status === 'invited' ? signIns.get(u.id)?.link_expires_at ?? null : null,
        open_requests: load.requests.get(u.id) ?? 0,
        customers: load.customers.get(u.id) ?? 0,
        exceptions: load.exceptions.get(u.id) ?? 0,
      }));
    });
  }

  async add(session: AuthenticatedSession, p: { email: string; name?: string; role: UserRole; password?: string }) {
    const { tenantId } = session;
    const userId = crypto.randomUUID();
    const email = p.email.trim().toLowerCase();
    const name = p.name?.trim() || nameFromEmail(email);
    const passHash = p.password ? await this.auth.hashPassword(p.password) : null;
    const taken = () => conflict('Someone already signs in with that email');
    const created = await this.tenancy.withTenant(tenantId, async (tx) => {
      if (await tx.user.findFirst({ where: { email }, select: { id: true } })) throw taken();
      const u = await tx.user.create({
        data: { id: userId, tenant_id: tenantId, name, email, role: p.role, status: passHash ? 'active' : 'invited' },
      });
      await this.log(tx, session, passHash ? 'user.create' : 'user.invite', userId, { after: { email, role: p.role } });
      return u;
    });

    try {
      await this.platform.createIdentity(userId, tenantId, email, passHash);
    } catch (err) {
      // An email can sign in to one workspace only, and this one belongs to another.
      await this.tenancy.withTenant(tenantId, (tx) => tx.user.delete({ where: { id: userId } }));
      if (/23505|duplicate key/.test(String((err as Error).message))) throw taken();
      throw err;
    }
    return { ...created, ...(passHash ? { passwordLink: null, emailed: false } : await this.sendInvitation(session, created)) };
  }

  /** One wrong address does not hold up the others. */
  async inviteMany(session: AuthenticatedSession, role: UserRole, people: Array<{ email: string; name?: string }>) {
    const items = [];
    for (const p of people) {
      const email = p.email.trim().toLowerCase();
      try {
        const { id, name, passwordLink, emailed } = await this.add(session, { ...p, role });
        items.push({ email, ok: true as const, id, name, emailed, passwordLink });
      } catch (err) {
        if (!(err instanceof AppError)) throw err;
        items.push({ email, ok: false as const, error: err.message });
      }
    }
    return items;
  }

  /** Sends the invitation again with a new link. The old one stops working. */
  async inviteAgain(session: AuthenticatedSession, id: string) {
    const user = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const u = await tx.user.findUnique({ where: { id } });
      if (!u) throw notFound();
      if (u.status !== 'invited') throw conflict('They have already joined');
      await this.log(tx, session, 'user.invite', id);
      return u;
    });
    return this.sendInvitation(session, user);
  }

  /** Takes back an invitation, for a wrong address or a change of mind. The address can then be used again. */
  async withdraw(session: AuthenticatedSession, id: string): Promise<void> {
    const user = await this.tenancy.withTenant(session.tenantId, (tx) => tx.user.findUnique({ where: { id } }));
    if (!user) throw notFound();
    if (!(await this.platform.withdrawInvitation(id, session.tenantId))) {
      throw conflict('They have already joined. Remove their access instead, so that what they did stays on record');
    }
    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      await tx.customer.updateMany({ where: { owner_user_id: id }, data: { owner_user_id: null } });
      await tx.user.delete({ where: { id } });
      await this.log(tx, session, 'user.invite_withdrawn', id, { before: { email: user.email, role: user.role } });
    });
  }

  async change(
    session: AuthenticatedSession,
    id: string,
    p: { name?: string; role?: UserRole; status?: 'active' | 'disabled'; handOverTo?: string | null },
  ) {
    // So a workspace always keeps at least the admin who is making the change.
    if (id === session.userId && (p.status === 'disabled' || (p.role !== undefined && p.role !== session.role))) {
      throw new AppError('VALIDATION_FAILED', 'Ask another admin to change your own access', HttpStatus.BAD_REQUEST);
    }
    const joined = (await this.platform.listSignIns(session.tenantId)).find((r) => r.user_id === id)?.has_joined ?? false;
    const updated = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      // One change at a time, and only by someone who is still an admin: two admins removing each other would leave none.
      await tx.$executeRaw`SELECT 1 FROM public.tenant_settings WHERE tenant_id = ${session.tenantId}::uuid FOR UPDATE`;
      const me = await tx.user.findUnique({ where: { id: session.userId }, select: { role: true, status: true } });
      if (me && (me.role !== 'admin' || me.status !== 'active')) {
        throw new AppError('FORBIDDEN', 'You are no longer an admin here', HttpStatus.FORBIDDEN);
      }
      const existing = await tx.user.findUnique({ where: { id } });
      if (!existing) throw notFound();
      const leaves = p.status === 'disabled' || p.role === 'readonly';
      const moved = leaves ? await handOver(tx, { tenantId: session.tenantId, from: existing, to: p.handOverTo ?? null, byUserId: session.userId }) : null;
      // Nobody can send from their mailbox once they are gone.
      if (p.status === 'disabled') await tx.mailAccount.deleteMany({ where: { user_id: id } });
      const u = await tx.user.update({
        where: { id },
        data: {
          name: p.name,
          role: p.role,
          status: p.status === 'active' && !joined ? 'invited' : p.status,
          updated_at: new Date(),
        },
      });
      await this.log(tx, session, 'user.update', id, { before: existing, after: { ...u, ...(moved ? { handedOver: moved, to: p.handOverTo ?? null } : {}) } });
      return u;
    });
    if (p.status !== undefined) await this.platform.setIdentityDisabled(id, p.status === 'disabled');
    return updated;
  }

  /** For a holiday or a change of territory. They keep their sign-in. */
  async handOver(session: AuthenticatedSession, id: string, to: string | null) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const from = await tx.user.findUnique({ where: { id } });
      if (!from) throw notFound();
      const moved = await handOver(tx, { tenantId: session.tenantId, from, to, byUserId: session.userId });
      await this.log(tx, session, 'user.hand_over', id, { after: { ...moved, to } });
      return moved;
    });
  }

  /** A new link for someone who lost theirs or forgot their password. */
  async passwordLink(session: AuthenticatedSession, id: string) {
    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      if (!(await tx.user.findUnique({ where: { id }, select: { id: true } }))) throw notFound();
    });
    const link = await this.auth.issuePasswordLink(session.tenantId, id, session.userId);
    await this.tenancy.withTenant(session.tenantId, (tx) => this.log(tx, session, 'user.password_link', id));
    return link;
  }

  /** For someone who lost the phone with their codes. They sign in with the password and can set it up again. */
  async resetTwoStep(session: AuthenticatedSession, id: string, password: string): Promise<void> {
    if (id === session.userId) {
      throw new AppError('VALIDATION_FAILED', 'Another admin has to do this for you', HttpStatus.BAD_REQUEST);
    }
    await this.auth.confirmPassword(session, password);
    await this.turnCodesOff({ tenantId: session.tenantId, userId: session.userId }, id, 'An admin of your workspace');
  }

  /** `userId` is null when Counterdesk support does it, for the only admin of a workspace. */
  async turnCodesOff(by: Actor, id: string, who: string): Promise<void> {
    const email = await this.tenancy.withTenant(by.tenantId, async (tx) => {
      const user = await tx.user.findUnique({ where: { id }, select: { email: true } });
      if (!user) throw notFound();
      await this.log(tx, by, 'user.two_step_reset', id);
      return user.email;
    });
    await this.platform.setMfaSecret(id, null);
    await this.mail.send(
      email,
      'Two-factor authentication was turned off for you',
      systemMail({
        title: 'Two-factor authentication was turned off for you',
        lines: [
          `${who} turned off two-factor authentication on your Counterdesk account. You now sign in with your password alone, and can turn it on again under Your account.`,
        ],
        button: { label: 'Open your account', url: `${getConfig().WEB_BASE_URL}/email` },
        after: 'If you did not ask for this, tell your admin at once.',
      }),
    );
  }

  /** Counterdesk support sends someone a way in. It goes to their own address, never to whoever sends it, unless this server has no mail. */
  async helpSignIn(tenantId: string, id: string): Promise<{ emailed: true } | { emailed: false; link: string; expiresAt: Date }> {
    const user = await this.tenancy.withTenant(tenantId, async (tx) => {
      const u = await tx.user.findUnique({ where: { id } });
      if (!u) throw notFound();
      return u;
    });
    const link = await this.auth.issuePasswordLink(tenantId, id, id);
    await this.tenancy.withTenant(tenantId, (tx) => this.log(tx, { tenantId, userId: null }, 'user.password_link', id));
    const workspace = (await this.platform.getWorkspace(tenantId))?.name ?? 'your company';
    const emailed =
      user.status === 'invited'
        ? await this.mail.invite(user.email, { name: user.name, workspace, role: UserRoleSchema.parse(user.role), ...link })
        : await this.mail.newPassword(user.email, link);
    if (emailed) return { emailed };
    // The link would let whoever sees it in, so a mail that failed is no reason to show it.
    if (this.mail.configured) throw new AppError('INTERNAL', `The email to ${user.email} could not be sent. Look at System, then try again.`, HttpStatus.BAD_GATEWAY);
    return { emailed, link: link.url, expiresAt: link.expiresAt };
  }

  private async sendInvitation(session: AuthenticatedSession, user: { id: string; email: string; name: string; role: string }) {
    const passwordLink = await this.auth.issuePasswordLink(session.tenantId, user.id, session.userId);
    const workspace = (await this.platform.getWorkspace(session.tenantId))?.name ?? 'your company';
    const emailed = await this.mail.invite(user.email, { name: user.name, workspace, by: session.name, role: UserRoleSchema.parse(user.role), ...passwordLink });
    return { passwordLink, emailed };
  }

  private log(tx: TenantTx, by: Actor, action: string, entityId: string, change: { before?: unknown; after?: unknown } = {}) {
    return this.audit.log(tx, { tenantId: by.tenantId, actorType: by.userId ? 'user' : 'system', actorId: by.userId, action, entity: 'user', entityId, ...change });
  }
}
