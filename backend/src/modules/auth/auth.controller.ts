import { Body, Controller, Get, HttpCode, Patch, Post, Req, Res } from '@nestjs/common';
import { LoginRequestSchema, MfaVerifyRequestSchema, PRODUCT_NAME } from '@cd/contracts';
import type { Response } from 'express';
import { z } from 'zod';
import { logJson } from '../../common/logger.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { PlanService } from '../billing/plan.service.js';
import { SystemMailService } from '../mail/system-mail.service.js';
import { PlatformService } from '../platform/platform.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { AfterPlanEnded, BeforeTwoStep, CurrentSession, Public } from './auth.guard.js';
import type { RequestWithSession } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import type { AuthenticatedSession } from './auth.service.js';
import { setSessionCookie } from './session-cookie.js';

const MfaConfirmSchema = z.object({
  secretBase32: z.string().min(16),
  code: z.string().length(6),
  /** Code from the authenticator already in use; required when there is one. */
  currentCode: z.string().length(6).optional(),
});

const LinkTokenSchema = z.object({ token: z.string().regex(/^[0-9a-f]{64}$/) });
const ForgottenSchema = z.object({ email: z.string().email() });
const NewPasswordSchema = z.string().min(10).max(128);
const SetPasswordSchema = LinkTokenSchema.extend({ password: NewPasswordSchema, name: z.string().trim().min(1).max(200).optional() });
const ChangePasswordSchema = z.object({ current: z.string().min(1).max(200), next: NewPasswordSchema });
/** What people decide about themselves. Role and status are an admin's to change. */
const PatchMeSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  emailAlerts: z.boolean().optional(),
  firstStepsHidden: z.boolean().optional(),
});

@Controller('v1/auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly tenancy: TenancyService,
    private readonly platform: PlatformService,
    private readonly mail: SystemMailService,
    private readonly plans: PlanService,
  ) {}

  @Public()
  @Post('login')
  @HttpCode(200)
  async login(
    @Body(new ZodValidationPipe(LoginRequestSchema)) body: z.infer<typeof LoginRequestSchema>,
    @Req() req: RequestWithSession,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.login({
      email: body.email,
      password: body.password,
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
      requestId: req.requestId ?? null,
    });

    if (result.mfaRequired) {
      return { mfaRequired: true, pendingToken: result.pendingToken };
    }

    setSessionCookie(res, result.sessionToken);
    return {
      mfaRequired: false,
      csrfToken: result.csrfToken,
      user: {
        id: result.session.userId,
        tenantId: result.session.tenantId,
        email: result.session.email,
        name: result.session.name,
        role: result.session.role,
        permissions: result.session.permissions,
      },
    };
  }

  @Public()
  @Post('mfa')
  @HttpCode(200)
  async verifyMfa(
    @Body(new ZodValidationPipe(MfaVerifyRequestSchema)) body: z.infer<typeof MfaVerifyRequestSchema>,
    @Req() req: RequestWithSession,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.verifyMfa({
      pendingToken: body.pendingToken,
      code: body.code,
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
      requestId: req.requestId ?? null,
    });
    setSessionCookie(res, result.sessionToken);
    return {
      mfaRequired: false,
      csrfToken: result.csrfToken,
      user: {
        id: result.session.userId,
        tenantId: result.session.tenantId,
        email: result.session.email,
        name: result.session.name,
        role: result.session.role,
        permissions: result.session.permissions,
      },
    };
  }

  /** Says the same whether or not the address signs in here, so it cannot be used to find out who does. */
  @Public()
  @Post('password-link/request')
  @HttpCode(200)
  requestPasswordLink(@Body(new ZodValidationPipe(ForgottenSchema)) body: z.infer<typeof ForgottenSchema>) {
    void this.auth.emailPasswordLink(body.email).catch((err: unknown) =>
      logJson('error', 'A password link was not made', { err: err instanceof Error ? err.message : String(err) }),
    );
    return { emailed: this.mail.configured };
  }

  @Public()
  @Post('password-link/check')
  @HttpCode(200)
  async checkPasswordLink(@Body(new ZodValidationPipe(LinkTokenSchema)) body: z.infer<typeof LinkTokenSchema>) {
    return this.auth.checkPasswordLink(body.token);
  }

  @Public()
  @Post('password-link/use')
  @HttpCode(200)
  async usePasswordLink(
    @Body(new ZodValidationPipe(SetPasswordSchema)) body: z.infer<typeof SetPasswordSchema>,
    @Req() req: RequestWithSession,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { email, signIn } = await this.auth.usePasswordLink(body.token, body.password, {
      name: body.name,
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });
    if (signIn) setSessionCookie(res, signIn.sessionToken);
    return { email, signedIn: Boolean(signIn), csrfToken: signIn?.csrfToken };
  }

  @AfterPlanEnded()
  @Post('password')
  async changePassword(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(ChangePasswordSchema)) body: z.infer<typeof ChangePasswordSchema>,
    @Req() req: RequestWithSession,
    @Res({ passthrough: true }) res: Response,
  ) {
    const fresh = await this.auth.changePassword(session, body.current, body.next, { ip: req.ip ?? null, userAgent: req.headers['user-agent'] ?? null });
    setSessionCookie(res, fresh.sessionToken);
    return { csrfToken: fresh.csrfToken };
  }

  @AfterPlanEnded()
  @Patch('me')
  async patchMe(@CurrentSession() session: AuthenticatedSession, @Body(new ZodValidationPipe(PatchMeSchema)) body: z.infer<typeof PatchMeSchema>) {
    const { name, ...preferences } = body;
    await this.tenancy.withTenant(session.tenantId, async (tx) => {
      await tx.$executeRaw`
        UPDATE public.users SET name = coalesce(${name ?? null}, name), preferences = preferences || ${JSON.stringify(preferences)}::jsonb, updated_at = now()
        WHERE id = ${session.userId}::uuid
      `;
    });
    return { ok: true };
  }

  @AfterPlanEnded()
  @BeforeTwoStep()
  @Post('logout')
  @HttpCode(200)
  async logout(@Req() req: RequestWithSession, @Res({ passthrough: true }) res: Response) {
    const rawCookie = (req.cookies?.['cd_session'] as string | undefined) ?? '';
    await this.auth.logout(rawCookie);
    res.clearCookie('cd_session', { path: '/' });
    return { ok: true };
  }

  @BeforeTwoStep()
  @Get('me')
  async me(@CurrentSession() session: AuthenticatedSession) {
    const { settings, preferences } = await this.tenancy.withTenant(session.tenantId, async (tx) => ({
      settings: await tx.tenantSettings.findUnique({ where: { tenant_id: session.tenantId } }),
      preferences: ((await tx.user.findUnique({ where: { id: session.userId }, select: { preferences: true } }))?.preferences ?? {}) as Record<string, unknown>,
    }));
    const [workspace, plan] = await Promise.all([this.platform.getWorkspace(session.tenantId), this.plans.describe(session.tenantId)]);
    return {
      productName: PRODUCT_NAME,
      workspace: { name: workspace?.name ?? '', deleteAfter: workspace?.delete_after ?? null },
      plan: { id: plan.plan, name: plan.name, state: plan.state, endsAt: plan.endsAt, locksAt: plan.locksAt, unpaid: plan.status === 'grace' || plan.status === 'past_due' },
      csrfToken: session.csrfToken,
      user: {
        id: session.userId,
        tenantId: session.tenantId,
        email: session.email,
        name: session.name,
        role: session.role,
        permissions: session.permissions,
        emailAlerts: preferences.emailAlerts !== false,
        firstStepsHidden: preferences.firstStepsHidden === true,
        mustAddTwoStep: session.mustAddTwoStep,
        twoStep: (await this.platform.lookupLogin(session.email))?.mfa_enabled ?? false,
      },
      settings: settings
        ? {
            currency: settings.currency,
            timezone: settings.timezone,
            verticalPack: settings.vertical_pack,
            quoteValidityDays: settings.quote_validity_days,
            sendMode: settings.send_mode,
            featureFlags: settings.feature_flags,
            // The logo is large and nothing signed in needs it from here.
            branding: { ...(settings.branding as Record<string, unknown>), logoDataUrl: undefined },
          }
        : null,
    };
  }

  @AfterPlanEnded()
  @BeforeTwoStep()
  @Post('mfa/setup')
  async setupMfa(@CurrentSession() session: AuthenticatedSession) {
    return this.auth.setupMfa(session.userId, session.email);
  }

  @AfterPlanEnded()
  @BeforeTwoStep()
  @Post('mfa/confirm')
  async confirmMfa(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(MfaConfirmSchema)) body: z.infer<typeof MfaConfirmSchema>,
  ) {
    await this.auth.confirmMfa({
      userId: session.userId,
      tenantId: session.tenantId,
      email: session.email,
      ...body,
    });
    return { ok: true };
  }
}
