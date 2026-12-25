import crypto from 'node:crypto';
import { Body, Controller, Get, HttpStatus, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { sha256Bytes } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { AfterPlanEnded, CurrentSession } from './auth.guard.js';
import type { AuthenticatedSession } from './auth.service.js';
import { AuthService } from './auth.service.js';
import { setSessionCookie } from './session-cookie.js';
import { PlatformService } from '../platform/platform.service.js';

const SwitchTenantSchema = z.object({ tenantId: z.string().uuid() });

/** Someone who works in more than one workspace. */
@Controller('v1/auth')
export class MembershipsController {
  constructor(
    private readonly platform: PlatformService,
    private readonly auth: AuthService,
  ) {}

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

  @AfterPlanEnded()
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
