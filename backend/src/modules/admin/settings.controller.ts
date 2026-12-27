import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import crypto from 'node:crypto';
import { Body, Controller, Delete, Get, HttpStatus, Param, Patch, Post } from '@nestjs/common';
import { FreightSchema, NonNegativeDecimalSchema, OPTIONAL_STEPS, hasPermission } from '@cd/contracts';
import { z } from 'zod';
import { getRegionPack } from '@cd/vertical-packs';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AuditService } from '../audit/audit.service.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { setupSteps } from './setup-steps.js';
import { READ_CATALOG } from './maintenance.processor.js';
import { QUEUES } from '../understanding/pipeline.constants.js';
import { ExampleService } from '../workspace/example.service.js';
import { onboardingOf, saveOnboarding } from '../workspace/example.js';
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
  verticalPack: z.enum(['fasteners', 'pvf', 'electrical']).optional(),
  regionPack: z.enum(['us', 'ca', 'uk']).optional(),
  branding: BrandingSchema.optional(),
  quoteValidityDays: z.number().int().min(1).max(365).optional(),
  defaultFreight: FreightSchema.extend({ value: NonNegativeDecimalSchema }).nullable().optional(),
  repViewAll: z.boolean().optional(),
  requireShipTo: z.boolean().optional(),
  requireDueDate: z.boolean().optional(),
  weeklyEmail: z.boolean().optional(),
  followupDays: z
    .array(z.number().int().min(1).max(90))
    .max(5)
    .refine((days) => new Set(days).size === days.length, 'Each day can be there once')
    .optional(),
  requireTwoStep: z.boolean().optional(),
  featureFlags: z.record(z.string(), z.boolean()).optional(),
});

const SetupSchema = z.object({
  skip: z.object({ id: z.enum(OPTIONAL_STEPS), skipped: z.boolean() }).optional(),
  reminders: z.boolean().optional(),
});

const share = (label: string) =>
  z.string().regex(/^(0(\.\d+)?|1(\.0+)?)$/, `${label} has to be between 0 and 1, for example 0.15 for 15%`);
const THRESHOLD_VALUES: Record<string, z.ZodType<string>> = {
  'confidence.green': share('Confidence'),
  'margin.floor': share('The lowest margin'),
  'approval.no_cost': z.enum(['true', 'false']),
  'approval.total': z.string().regex(/^\d{1,9}(\.\d{1,2})?$/, 'Has to be an amount, or 0 for no limit'),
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

const CreateMailboxSchema = z.object({
  displayAddress: z.string().email(),
});

async function notInUse(tx: TenantTx, address: string, by?: string): Promise<void> {
  if (await tx.mailbox.findFirst({ where: { display_address: address, ...(by ? { id: { not: by } } : {}) } })) {
    throw new AppError('VERSION_CONFLICT', `${address} is already in the list`, HttpStatus.CONFLICT);
  }
}

@Controller('v1')
export class SettingsController {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly audit: AuditService,
    private readonly example: ExampleService,
    @InjectQueue(QUEUES.MAINTENANCE) private readonly queue: Queue,
  ) {}

  @Get('settings')
  async getSettings(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return tx.tenantSettings.findUnique({ where: { tenant_id: session.tenantId } });
    });
  }

  @Get('settings/setup')
  @RequirePermission('admin:users')
  async setupStatus(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const { example, remindersOff } = await onboardingOf(tx);
      return { steps: await setupSteps(tx), example: example ? 'open' : example === null ? 'gone' : 'none', reminders: !remindersOff };
    });
  }

  @Patch('settings/setup')
  @RequirePermission('admin:users')
  async changeSetup(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(SetupSchema)) body: z.infer<typeof SetupSchema>) {
    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      // One after another, or the second of two quick clicks would write over the first.
      await tx.$executeRaw`SELECT 1 FROM public.tenant_settings FOR UPDATE`;
      const { skipped = [] } = await onboardingOf(tx);
      await saveOnboarding(tx, {
        ...(body.skip ? { skipped: [...skipped.filter((id) => id !== body.skip!.id), ...(body.skip.skipped ? [body.skip.id] : [])] } : {}),
        ...(body.reminders === undefined ? {} : { remindersOff: !body.reminders }),
      });
    });
    return this.setupStatus(session);
  }

  /** A made-up request to look at. */
  @Post('settings/example')
  @RequirePermission('admin:users')
  startExample(@CurrentSession() session: AuthenticatedSession) {
    return this.example.start(session);
  }

  @Delete('settings/example')
  @RequirePermission('admin:users')
  async removeExample(@CurrentSession() session: AuthenticatedSession) {
    await this.example.remove(session.tenantId);
    return { ok: true };
  }

  @Patch('settings')
  @RequirePermission('thresholds:manage')
  async patchSettings(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(PatchSettingsSchema)) body: z.infer<typeof PatchSettingsSchema>,
  ) {
    if (body.requireTwoStep !== undefined) {
      if (!hasPermission(session.role, 'admin:users')) {
        throw new AppError('FORBIDDEN', 'Only an admin can change this', HttpStatus.FORBIDDEN);
      }
      if (body.requireTwoStep && !(await this.platform.lookupLogin(session.email))?.mfa_enabled) {
        throw new AppError('VALIDATION_FAILED', 'Turn on two-factor authentication for yourself first, under Your account', HttpStatus.BAD_REQUEST);
      }
    }
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const before = await tx.tenantSettings.findUnique({ where: { tenant_id: session.tenantId }, select: { vertical_pack: true } });
      const updated = await tx.tenantSettings.update({
        where: { tenant_id: session.tenantId },
        data: {
          ...(body.verticalPack !== undefined ? { vertical_pack: body.verticalPack } : {}),
          ...(body.regionPack !== undefined ? { region_pack: body.regionPack, currency: getRegionPack(body.regionPack).currency } : {}),
          ...(body.branding !== undefined ? { branding: body.branding as object } : {}),
          ...(body.quoteValidityDays !== undefined ? { quote_validity_days: body.quoteValidityDays } : {}),
          ...(body.defaultFreight !== undefined ? { default_freight: body.defaultFreight as object } : {}),
          ...(body.repViewAll !== undefined ? { rep_view_all: body.repViewAll } : {}),
          ...(body.requireShipTo !== undefined ? { require_ship_to: body.requireShipTo } : {}),
          ...(body.requireDueDate !== undefined ? { require_due_date: body.requireDueDate } : {}),
          ...(body.weeklyEmail !== undefined ? { weekly_email: body.weeklyEmail } : {}),
          ...(body.followupDays !== undefined ? { followup_days: [...body.followupDays].sort((a, b) => a - b) } : {}),
          ...(body.requireTwoStep !== undefined ? { require_two_step: body.requireTwoStep } : {}),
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
      if (updated.vertical_pack !== before?.vertical_pack) {
        // Put here, so that the trade is not changed without it. The wait lets this change be saved first.
        await this.queue.add(READ_CATALOG, { tenantId: session.tenantId }, { delay: 1_000, removeOnComplete: true, removeOnFail: 20, attempts: 5, backoff: { type: 'exponential', delay: 5_000 } });
      }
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

  @Get('mailboxes')
  async listMailboxes(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      // Requests typed in or uploaded are kept under a mailbox of their own, which is no address.
      return { items: await tx.mailbox.findMany({ where: { kind: 'redirect' }, orderBy: { created_at: 'asc' } }) };
    });
  }

  @Post('mailboxes')
  @RequirePermission('admin:mailboxes')
  async createMailbox(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(CreateMailboxSchema)) body: z.infer<typeof CreateMailboxSchema>,
  ) {
    const address = body.displayAddress.toLowerCase();
    await this.tenancy.withTenant(session.tenantId, (tx) => notInUse(tx, address));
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
          display_address: address,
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

  /** An address typed wrong. Where its copies go stays the same, so nothing has to change at the mail server. */
  @Patch('mailboxes/:id')
  @RequirePermission('admin:mailboxes')
  async renameMailbox(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(CreateMailboxSchema)) body: z.infer<typeof CreateMailboxSchema>,
  ) {
    const address = body.displayAddress.toLowerCase();
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const before = await tx.mailbox.findFirst({ where: { id, kind: 'redirect' } });
      if (!before) throw new AppError('NOT_FOUND', 'Address not found', HttpStatus.NOT_FOUND);
      await notInUse(tx, address, id);
      const mailbox = await tx.mailbox.update({ where: { id }, data: { display_address: address, updated_at: new Date() } });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'mailbox.update',
        entity: 'mailbox',
        entityId: id,
        before: { address: before.display_address },
        after: { address },
      });
      return mailbox;
    });
  }

  @Delete('mailboxes/:id')
  @RequirePermission('admin:mailboxes')
  async removeMailbox(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    const gone = await this.tenancy.withTenant(session.tenantId, async (tx) => {
      const mailbox = await tx.mailbox.findFirst({ where: { id, kind: 'redirect' } });
      if (!mailbox) throw new AppError('NOT_FOUND', 'Address not found', HttpStatus.NOT_FOUND);
      if (await tx.message.findFirst({ where: { mailbox_id: id }, select: { id: true } })) {
        throw new AppError('INVALID_TRANSITION', 'Emails have come in through this address, so it stays in the list. You can change how it is written.', HttpStatus.CONFLICT);
      }
      await tx.mailbox.delete({ where: { id } });
      await this.audit.log(tx, {
        tenantId: session.tenantId,
        actorType: 'user',
        actorId: session.userId,
        action: 'mailbox.delete',
        entity: 'mailbox',
        entityId: id,
        before: { address: mailbox.display_address },
      });
      return mailbox;
    });
    await this.platform.registerIntakeRoute(gone.intake_address, session.tenantId, id, false);
    return { ok: true };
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

