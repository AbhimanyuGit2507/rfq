import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PlatformService } from '../platform/platform.service.js';

export type TenantTx = Prisma.TransactionClient;

@Injectable()
export class TenancyService {
  constructor(private readonly platform: PlatformService) {}

  async withTenant<T>(
    tenantId: string,
    work: (tx: TenantTx) => Promise<T>,
    opts: { timeoutMs?: number } = {},
  ): Promise<T> {
    const prisma = this.platform.getPrismaClient();
    return prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
        return work(tx);
      },
      { maxWait: 5_000, timeout: opts.timeoutMs ?? 15_000 },
    );
  }
}

