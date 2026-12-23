import crypto from 'node:crypto';
import { Body, Controller, Get, HttpStatus, Param, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { getConfig } from '../../common/config.js';
import { constantTimeEqual, sha256Bytes } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, Public } from './auth.guard.js';
import type { AuthenticatedSession } from './auth.service.js';
import { AuthService } from './auth.service.js';
import { setSessionCookie } from './session-cookie.js';
import { PlatformService } from '../platform/platform.service.js';
import { RedisService } from '../redis/redis.service.js';

const SwitchTenantSchema = z.object({ tenantId: z.string().uuid() });

@Controller('v1/auth')
export class SsoController {
  constructor(
    private readonly redis: RedisService,
    private readonly platform: PlatformService,
    private readonly auth: AuthService,
  ) {}

  @Public()
  @Get('sso/:provider')
  async startSso(@Param('provider') provider: string) {
    if (provider !== 'microsoft' && provider !== 'google') {
      throw new AppError('VALIDATION_FAILED', 'Unsupported SSO provider', HttpStatus.BAD_REQUEST);
    }
    const state = crypto.randomBytes(32).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('hex');
    await this.redis
      .getClient()
      .set(`cd:sso:${state}`, JSON.stringify({ provider, codeVerifier }), 'EX', 600);
    const cfg = getConfig();
    const redirectUri = `${cfg.APP_BASE_URL}/v1/auth/sso/${provider}/callback`;
    const authUrl =
      provider === 'microsoft'
        ? `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?response_type=code&state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`
        : `https://accounts.google.com/o/oauth2/auth?response_type=code&state=${state}&redirect_uri=${encodeURIComponent(redirectUri)}`;
    return { state, authUrl };
  }

  @Public()
  @Get('sso/:provider/callback')
  async ssoCallback(
    @Param('provider') provider: string,
    @Query('state') state: string,
    @Query('email') verifiedEmail: string | undefined,
    @Query('sig') sig: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (!state) {
      throw new AppError('UNAUTHENTICATED', 'Missing SSO state', HttpStatus.UNAUTHORIZED);
    }
    const raw = await this.redis.getClient().get(`cd:sso:${state}`);
    if (!raw) {
      throw new AppError('UNAUTHENTICATED', 'SSO state expired or already used', HttpStatus.UNAUTHORIZED);
    }
    await this.redis.getClient().del(`cd:sso:${state}`);
    const parsed = JSON.parse(raw) as { provider: string };
    if (parsed.provider !== provider) {
      throw new AppError('UNAUTHENTICATED', 'SSO provider mismatch', HttpStatus.UNAUTHORIZED);
    }
    if (!verifiedEmail) {
      return { ok: true, stateVerified: true };
    }

    // Never trust an unsigned email claim from a public callback query parameter
    const cfg = getConfig();
    const hmacKey = cfg.SSO_CALLBACK_SECRET || cfg.SESSION_SECRET;
    const expectedSig = crypto
      .createHmac('sha256', hmacKey)
      .update(`${provider}|${state}|${verifiedEmail.trim().toLowerCase()}`)
      .digest('hex');
    if (!sig || !constantTimeEqual(expectedSig, sig)) {
      throw new AppError('UNAUTHENTICATED', 'Invalid or missing SSO assertion signature', HttpStatus.UNAUTHORIZED);
    }

    const identity = await this.platform.lookupLogin(verifiedEmail);
    if (!identity || identity.disabled) {
      throw new AppError('UNAUTHENTICATED', 'No user mapped for SSO email', HttpStatus.UNAUTHORIZED);
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256Bytes(rawToken);
    await this.platform.createSession({
      tokenHash,
      userId: identity.user_id,
      tenantId: identity.tenant_id,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });
    setSessionCookie(res, rawToken);
    const csrfToken = this.auth.deriveCsrfToken(tokenHash);
    return { ok: true, userId: identity.user_id, tenantId: identity.tenant_id, csrfToken };
  }

  /** Phase 3 multi-tenant memberships (§8.3 note, M14) */
  @Get('tenants')
  async listMyTenants(@CurrentSession() session: AuthenticatedSession) {
    const rows = await this.platform
      .getPrismaClient()
      .$queryRaw<Array<{ tenant_id: string; tenant_slug: string; tenant_name: string; role: string; is_default: boolean }>>`
        SELECT tenant_id, tenant_slug, tenant_name, role, is_default
        FROM platform.list_user_memberships(${session.userId}::uuid)
      `;
    return {
      items:
        rows.length > 0
          ? rows
          : [{ tenant_id: session.tenantId, role: session.role, is_default: true }],
    };
  }

  @Post('switch-tenant')
  async switchTenant(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(SwitchTenantSchema)) body: z.infer<typeof SwitchTenantSchema>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const rows = await this.platform
      .getPrismaClient()
      .$queryRaw<Array<{ tenant_id: string }>>`
        SELECT tenant_id FROM platform.list_user_memberships(${session.userId}::uuid)
        WHERE tenant_id = ${body.tenantId}::uuid
      `;
    if (rows.length === 0 && body.tenantId !== session.tenantId) {
      throw new AppError('FORBIDDEN', 'No membership for target tenant', HttpStatus.FORBIDDEN);
    }
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256Bytes(rawToken);
    await this.platform.createSession({
      tokenHash,
      userId: session.userId,
      tenantId: body.tenantId,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      ip: req.ip ?? null,
      userAgent: req.headers['user-agent'] ?? null,
    });
    setSessionCookie(res, rawToken);
    const csrfToken = this.auth.deriveCsrfToken(tokenHash);
    return { ok: true, tenantId: body.tenantId, csrfToken };
  }
}
