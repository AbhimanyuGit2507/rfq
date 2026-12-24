import { getConfig } from '../../common/config.js';
import { systemMail } from '../mail/system-mail.js';
import crypto from 'node:crypto';
import { Body, Controller, Get, HttpStatus, Param, Patch, Post } from '@nestjs/common';
import { CreateUserRequestSchema, UserRoleSchema } from '@cd/contracts';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { AuthService } from '../auth/auth.service.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { newIntakeAddress } from '../workspace/provision.js';

const text = z.string().trim().max(2000).nullable().optional();
/** What buyers see of the distributor, on the quote PDF and the buyer's page. */
const BrandingSchema = z.object({
  companyName: text,
  address: text,
  phone: text,
  email: text,
  footerNote: text,
  termsText: text,
  primaryColor: text,
  accentColor: text,
  // A small picture kept with the settings; larger files do not fit a request.
  logoDataUrl: z
    .string()
    .max(80_000, 'The logo is too large')
    .regex(/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/, 'The logo has to be a PNG or JPEG picture')
    .nullable()
    .optional(),
});

const PatchSettingsSchema = z.object({
  verticalPack: z.string().optional(),
  regionPack: z.enum(['us', 'ca', 'uk']).optional(),
  branding: BrandingSchema.optional(),
  quoteValidityDays: z.number().int().min(1).max(365).optional(),
  defaultFreight: z.record(z.string(), z.unknown()).nullable().optional(),
  repViewAll: z.boolean().optional(),
  requireShipTo: z.boolean().optional(),
  requireDueDate: z.boolean().optional(),
  weeklyEmail: z.boolean().optional(),
  featureFlags: z.record(z.string(), z.boolean()).optional(),
});

const share = (label: string) =>
  z.string().regex(/^(0(\.\d+)?|1(\.0+)?)$/, `${label} has to be between 0 and 1, for example 0.15 for 15%`);
const THRESHOLD_VALUES: Record<string, z.ZodType<string>> = {
  'confidence.green': share('Confidence'),
  'margin.floor': share('The lowest margin'),
  'qty.anomaly.multiplier': z.string().regex(/^[1-9]\d*(\.\d+)?$/, 'Has to be a number of at least 1'),
  'cost.stale.days': z.string().regex(/^\d+$/, 'Has to be a whole number of days'),
  'cost.volatile.categories': z.string(),
};

/** Only settings that pricing reads: an unknown name would be saved and then ignored. */
const PatchThresholdsSchema = z.object({
  items: z.array(
    z.object({
      key: z.string().min(1),
      scope: z.enum(['tenant', 'category']).default('tenant'),
      scopeRef: z.string().default(''),
      value: z.string().min(1),
    }).superRefine((t, ctx) => {
      const schema = THRESHOLD_VALUES[t.key];
      if (!schema) return ctx.addIssue({ code: 'custom', path: ['key'], message: `Unknown setting "${t.key}"` });
      const checked = schema.safeParse(t.value);
      if (!checked.success) ctx.addIssue({ code: 'custom', path: ['value'], message: checked.error.issues[0]!.message });
    }),
  ),
});

const ConfirmSchema = z.object({ password: z.string().min(1).max(200) });
const PatchUserSchema = z.object({
  name: z.string().min(1).optional(),
  role: UserRoleSchema.optional(),
  status: z.enum(['active', 'disabled']).optional(),
});

const CreateMailboxSchema = z.object({
  displayAddress: z.string().email(),
});

@Controller('v1')
export class SettingsController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly mail: SystemMailService,
  ) {}

  @Get('settings')
  async getSettings(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return tx.tenantSettings.findUnique({ where: { tenant_id: session.tenantId } });
    });
  }

  /** Which of the first steps are done, worked out from what is there, so nothing has to be ticked by hand. */
  @Get('settings/setup')
  @RequirePermission('admin:users')
  async setupStatus(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const [settings, items, customers, mailboxes, users, requests, approved, floor] = await Promise.all([
        tx.tenantSettings.findUnique({ where: { tenant_id: session.tenantId } }),
        tx.catalogItem.count(),
        tx.customer.count(),
        tx.mailbox.count(),
        tx.user.count({ where: { status: { not: 'disabled' } } }),
        tx.rfq.count(),
        tx.quoteVersion.count({ where: { approved_at: { not: null } } }),
        tx.threshold.count({ where: { key: 'margin.floor' } }),
      ]);
      const branding = (settings?.branding ?? {}) as Record<string, string | null>;
      const steps = [
        { id: 'company', label: 'Add your company name and address', to: '/settings', done: Boolean(branding.address) },
        { id: 'catalog', label: 'Bring in your items', to: '/catalog', done: items > 0 },
        { id: 'customers', label: 'Bring in your customers', to: '/customers', done: customers > 0 },
        { id: 'email', label: 'Create the address buyer emails are redirected to', to: '/settings', done: mailboxes > 0 },
        { id: 'margin', label: 'Set the lowest margin a rep may quote', to: '/settings', done: floor > 0 },
        { id: 'team', label: 'Invite the people who will quote', to: '/settings', done: users > 1 },
        { id: 'request', label: 'Try one real request', to: '/inbox', done: requests > 0 },
        { id: 'quote', label: 'Approve your first quote', to: '/inbox', done: approved > 0 },
      ];
      return { steps };
    });
  }

  @Patch('settings')
  @RequirePermission('thresholds:manage')
  async patchSettings(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(PatchSettingsSchema)) body: z.infer<typeof PatchSettingsSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const updated = await tx.tenantSettings.update({
        where: { tenant_id: session.tenantId },
        data: {
          ...(body.verticalPack !== undefined ? { vertical_pack: body.verticalPack } : {}),
          ...(body.regionPack !== undefined ? { region_pack: body.regionPack } : {}),
          ...(body.branding !== undefined ? { branding: body.branding as object } : {}),
          ...(body.quoteValidityDays !== undefined ? { quote_validity_days: body.quoteValidityDays } : {}),
          ...(body.defaultFreight !== undefined ? { default_freight: body.defaultFreight as object } : {}),
          ...(body.repViewAll !== undefined ? { rep_view_all: body.repViewAll } : {}),
          ...(body.requireShipTo !== undefined ? { require_ship_to: body.requireShipTo } : {}),
          ...(body.requireDueDate !== undefined ? { require_due_date: body.requireDueDate } : {}),
          ...(body.weeklyEmail !== undefined ? { weekly_email: body.weeklyEmail } : {}),
          ...(body.featureFlags !== undefined ? { feature_flags: body.featureFlags as object } : {}),
          updated_at: new Date(),
        },
      });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'settings.update',
        entity: 'tenant_settings',
        entityId: updated.id,
        after: updated,
      });
      return updated;
    });
  }

  @Get('thresholds')
  async getThresholds(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return { items: await tx.threshold.findMany({ orderBy: { key: 'asc' } }) };
    });
  }

  @Patch('thresholds')
  @RequirePermission('thresholds:manage')
  async patchThresholds(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(PatchThresholdsSchema)) body: z.infer<typeof PatchThresholdsSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      for (const item of body.items) {
        await tx.threshold.upsert({
          where: {
            tenant_id_key_scope_scope_ref: {
              tenant_id: session.tenantId,
              key: item.key,
              scope: item.scope,
              scope_ref: item.scopeRef,
            },
          },
          create: {
            tenant_id: session.tenantId,
            key: item.key,
            scope: item.scope,
            scope_ref: item.scopeRef,
            value: item.value,
          },
          update: { value: item.value, updated_at: new Date() },
        });
      }
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'thresholds.update',
        entity: 'thresholds',
        entityId: session.tenantId,
        after: body.items,
      });
      return { items: await tx.threshold.findMany({ orderBy: { key: 'asc' } }) };
    });
  }

  @Get('users')
  @RequirePermission('admin:users')
  async listUsers(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return { items: await tx.user.findMany({ orderBy: { created_at: 'asc' } }) };
    });
  }

  @Post('users')
  @RequirePermission('admin:users')
  async createUser(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(CreateUserRequestSchema)) body: z.infer<typeof CreateUserRequestSchema>,
  ) {
    const userId = crypto.randomUUID();
    const passHash = body.password ? await this.auth.hashPassword(body.password) : null;

    const taken = () => new AppError('INVALID_TRANSITION', 'Someone already signs in with that email', HttpStatus.CONFLICT);
    const created = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const email = body.email.trim().toLowerCase();
      if (await tx.user.findFirst({ where: { email }, select: { id: true } })) throw taken();
      const u = await tx.user.create({
        data: {
          id: userId,
          tenant_id: session.tenantId,
          name: body.name,
          email,
          role: body.role,
          status: passHash ? 'active' : 'invited',
        },
      });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'user.create',
        entity: 'user',
        entityId: u.id,
        after: { email: u.email, role: u.role },
      });
      return u;
    });

    try {
      await this.platform.createIdentity(userId, session.tenantId, body.email, passHash);
    } catch (err) {
      // An email can sign in to one workspace only, and this one belongs to another.
      await this.tenancy.withTenant(session.tenantId, (tx) => tx.user.delete({ where: { id: userId } }));
      if (/23505|duplicate key/.test(String((err as Error).message))) throw taken();
      throw err;
    }
    const passwordLink = passHash ? null : await this.auth.issuePasswordLink(session.tenantId, userId, session.userId);
    const emailed = passwordLink
      ? await this.mail.invite(created.email, {
          name: created.name,
          workspace: (await this.platform.getWorkspace(session.tenantId))?.name ?? 'your company',
          ...passwordLink,
        })
      : false;
    return { ...created, passwordLink, emailed };
  }

  /** A new link for someone who lost theirs or forgot their password. */
  @Post('users/:id/password-link')
  @RequirePermission('admin:users')
  async createPasswordLink(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      if (!(await tx.user.findUnique({ where: { id }, select: { id: true } }))) {
        throw new AppError('NOT_FOUND', 'User not found', HttpStatus.NOT_FOUND);
      }
    });
    const link = await this.auth.issuePasswordLink(session.tenantId, id, session.userId);
    await this.tenancy.withTenant(session.tenantId, (tx) =>
      this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'user.password_link',
        entity: 'user',
        entityId: id,
      }),
    );
    return link;
  }

  /** For someone who lost the phone with their codes. They sign in with the password and can set it up again. */
  @Post('users/:id/two-step/reset')
  @RequirePermission('admin:users')
  async resetTwoStep(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(ConfirmSchema)) body: z.infer<typeof ConfirmSchema>,
  ) {
    if (id === session.userId) {
      throw new AppError('VALIDATION_FAILED', 'Another admin has to do this for you', HttpStatus.BAD_REQUEST);
    }
    await this.auth.confirmPassword(session, body.password);
    const email = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const user = await tx.user.findUnique({ where: { id }, select: { email: true } });
      if (!user) throw new AppError('NOT_FOUND', 'User not found', HttpStatus.NOT_FOUND);
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'user.two_step_reset',
        entity: 'user',
        entityId: id,
      });
      return user.email;
    });
    await this.platform.setMfaSecret(id, null);
    await this.mail.send(
      email,
      'Sign-in codes were turned off for you',
      systemMail({
        title: 'Sign-in codes were turned off for you',
        lines: [
          'An admin of your workspace turned off your Counterdesk sign-in codes. You now sign in with your password alone, and can turn the codes on again under Your account.',
        ],
        button: { label: 'Open your account', url: `${getConfig().WEB_BASE_URL}/email` },
        after: 'If you did not ask for this, tell your admin at once.',
      }),
    );
    return { ok: true };
  }

  @Patch('users/:id')
  @RequirePermission('admin:users')
  async patchUser(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(PatchUserSchema)) body: z.infer<typeof PatchUserSchema>,
  ) {
    // So a workspace always keeps at least the admin who is making the change.
    if (id === session.userId && (body.status === 'disabled' || (body.role !== undefined && body.role !== session.role))) {
      throw new AppError('VALIDATION_FAILED', 'Ask another admin to change your own access', HttpStatus.BAD_REQUEST);
    }
    const updated = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const existing = await tx.user.findUnique({ where: { id } });
      if (!existing) throw new AppError('NOT_FOUND', 'User not found', HttpStatus.NOT_FOUND);
      const u = await tx.user.update({
        where: { id },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.role !== undefined ? { role: body.role } : {}),
          ...(body.status !== undefined ? { status: body.status } : {}),
          updated_at: new Date(),
        },
      });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'user.update',
        entity: 'user',
        entityId: id,
        before: existing,
        after: u,
      });
      return u;
    });
    if (body.status !== undefined) {
      await this.platform.setIdentityDisabled(id, body.status === 'disabled');
    }
    return updated;
  }

  @Get('mailboxes')
  async listMailboxes(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return { items: await tx.mailbox.findMany({ orderBy: { created_at: 'asc' } }) };
    });
  }

  @Post('mailboxes')
  @RequirePermission('admin:mailboxes')
  async createMailbox(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(CreateMailboxSchema)) body: z.infer<typeof CreateMailboxSchema>,
  ) {
    const tenantRows = await this.platform.listActiveTenants();
    const t = tenantRows.find((r) => r.id === session.tenantId);
    const intakeAddress = newIntakeAddress(t?.slug ?? session.tenantId.slice(0, 8));
    const mailboxId = crypto.randomUUID();

    const mb = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const created = await tx.mailbox.create({
        data: {
          id: mailboxId,
          tenant_id: session.tenantId,
          kind: 'redirect',
          display_address: body.displayAddress.toLowerCase(),
          intake_address: intakeAddress,
          status: 'active',
        },
      });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'mailbox.create',
        entity: 'mailbox',
        entityId: created.id,
      });
      return created;
    });

    await this.platform.registerIntakeRoute(intakeAddress, session.tenantId, mailboxId, true);
    return mb;
  }

  @Post('mailboxes/:id/test')
  @RequirePermission('admin:mailboxes')
  async testMailbox(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const mb = await tx.mailbox.findUnique({ where: { id } });
      if (!mb) throw new AppError('NOT_FOUND', 'Mailbox not found', HttpStatus.NOT_FOUND);
      return {
        mailboxId: mb.id,
        intakeAddress: mb.intake_address,
        status: mb.status,
        lastMessageAt: mb.last_message_at,
        redirectHealthy: mb.status === 'active',
      };
    });
  }
}

