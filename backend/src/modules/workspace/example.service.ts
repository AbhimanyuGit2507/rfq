import { DEFAULT_PACK } from '@cd/vertical-packs';
import crypto from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { CatalogService } from '../catalog/catalog.service.js';
import { IntakeService } from '../intake/intake.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { EXAMPLE, exampleFor, onboardingOf, removeExample, SAMPLE, saveOnboarding } from './example.js';

const MAPPING = { erp_item_id: 'erp_item_id', sku: 'sku', name: 'name', base_uom: 'base_uom', list_price: 'list_price', standard_cost: 'standard_cost' };

/** A made-up request with a few made-up items, so a new customer sees a drafted quote before they have any file at hand. */
@Injectable()
export class ExampleService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly catalog: CatalogService,
    private readonly intake: IntakeService,
  ) {}

  private readonly starting = new Map<string, Promise<{ rfqId: string | null }>>();

  /** Asked again until the request has been read, and then says which one it is. Two clicks at once make one example. */
  start(session: Pick<AuthenticatedSession, 'tenantId' | 'userId' | 'email' | 'name'>): Promise<{ rfqId: string | null }> {
    const running = this.starting.get(session.tenantId);
    if (running) return running;
    const work = this.make(session).finally(() => this.starting.delete(session.tenantId));
    this.starting.set(session.tenantId, work);
    return work;
  }

  private async make({ tenantId, userId, email, name }: Pick<AuthenticatedSession, 'tenantId' | 'userId' | 'email' | 'name'>) {
    const plan = await this.tenancy.withTenant(tenantId, async (tx) => {
      if (await tx.catalogItem.count({ where: { is_active: true, NOT: { erp_item_id: { startsWith: SAMPLE } } } })) {
        throw new AppError('INVALID_TRANSITION', 'You have your own items. Paste a real request instead.', HttpStatus.CONFLICT);
      }
      const uploadId = (await onboardingOf(tx)).example ?? EXAMPLE + crypto.randomUUID();
      await saveOnboarding(tx, { example: uploadId });
      const isThere = await tx.message.findFirst({ where: { external_message_id: `upload:${uploadId}` }, select: { id: true } });
      const known = { tenant_id: tenantId, erp_customer_id: `${SAMPLE}customer` };
      const customer = await tx.customer.upsert({
        where: { tenant_id_erp_customer_id: known },
        create: { ...known, name: 'Sample Customer', terms: 'Net 30' },
        update: { is_active: true },
      });
      const pack = (await tx.tenantSettings.findFirst({ select: { vertical_pack: true } }))?.vertical_pack ?? DEFAULT_PACK;
      // The number makes a second example after a removed one another request, and not a copy of the first.
      return { uploadId, isThere, customerId: customer.id, text: exampleFor(pack, `S-${crypto.randomInt(1000, 10_000)}`) };
    });

    if (!plan.isThere) {
      const { importId } = await this.catalog.createImportFromCsv({ tenantId, userId, csvText: plan.text.csv, mode: 'delta' });
      await this.catalog.confirmImportMapping({ tenantId, importId, mapping: MAPPING });
    }
    const { rfqIds } = await this.intake.completeUpload({
      tenantId,
      userId,
      userEmail: email,
      userName: name,
      uploadId: plan.uploadId,
      subject: plan.text.subject,
      bodyText: plan.text.body,
      customerId: plan.customerId,
      files: [],
      requestId: crypto.randomUUID(),
    });
    return { rfqId: rfqIds[0] ?? null };
  }

  remove(tenantId: string): Promise<void> {
    return this.tenancy.withTenant(tenantId, (tx) => removeExample(tx));
  }
}
