import { Controller, Get, HttpStatus, Param } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { PlatformService } from '../platform/platform.service.js';

@Controller('v1/partners')
export class PartnersController {
  constructor(private readonly platform: PlatformService) {}

  /**
   * Partner console (M14, §31.6): reseller sees their tenants' health and onboarding status;
   * no business data (quotes/prices/customers) without explicit tenant consent.
   */
  @Get(':partnerId/tenants')
  @RequirePermission('audit:view')
  async listPartnerTenants(
    @CurrentSession() session: AuthenticatedSession,
    @Param('partnerId') partnerId: string,
  ) {
    const rows = await this.platform.getPrismaClient().$queryRaw<
      Array<{
        tenant_id: string;
        slug: string;
        name: string;
        status: string;
        plan: string;
        consented_data: boolean;
      }>
    >`
      SELECT tenant_id, slug, name, status, plan, consented_data
      FROM platform.list_partner_tenants(${partnerId}::uuid)
    `;
    if (!rows.some((r) => r.tenant_id === session.tenantId)) {
      throw new AppError('FORBIDDEN', 'Caller tenant is not affiliated with this reseller partner', HttpStatus.FORBIDDEN);
    }
    return { items: rows };
  }
}

