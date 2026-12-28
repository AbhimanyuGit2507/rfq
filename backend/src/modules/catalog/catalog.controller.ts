import { DEFAULT_PACK, itemAttributes, loadDefaultPack } from '@cd/vertical-packs';
import { substituteDifferences } from '../matching/substitutes.js';
import { Body, Controller, Get, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { NonNegativeDecimalSchema } from '@cd/contracts';
import { z } from 'zod';
import { AppError } from '../../common/errors.js';
import { ZodValidationPipe } from '../../common/zod-pipe.js';
import { CurrentSession, RequirePermission } from '../auth/auth.guard.js';
import type { AuthenticatedSession } from '../auth/auth.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';
import { CatalogService } from './catalog.service.js';

const CreateImportSchema = z.object({
  csvText: z.string().min(1),
  mode: z.enum(['full', 'delta']).default('full'),
});

const ConfirmMappingSchema = z.object({
  mapping: z.record(z.string(), z.string().nullable()),
});

const words = (most: number) => z.string().trim().max(most).transform((t) => t || null).nullable().optional();
const amount = NonNegativeDecimalSchema.nullable().optional();
const ChangeItemSchema = z.object({
  name: z.string().trim().min(1, 'The name is empty').max(500).optional(),
  description: words(2000),
  mpn: words(100),
  listPrice: amount,
  standardCost: amount,
  qtyAvailable: amount,
  isActive: z.boolean().optional(),
});

const PatchSpecsSchema = z.object({
  specsOverrides: z.record(z.string(), z.unknown()),
});

@Controller('v1/catalog')
export class CatalogController {
  constructor(
    private readonly catalog: CatalogService,
    private readonly tenancy: TenancyService,
  ) {}

  @Get('search')
  async search(
    @CurrentSession() session: AuthenticatedSession,
    @Query('q') q = '',
    @Query('attrs') attrsJson?: string,
  ) {
    let attrs: Record<string, unknown> | undefined;
    if (attrsJson) {
      try {
        attrs = JSON.parse(attrsJson) as Record<string, unknown>;
      } catch {
        attrs = undefined;
      }
    }
    const items = await this.catalog.searchManual({
      tenantId: session.tenantId,
      q,
      attrs,
    });
    // Items that an ERP keeps are changed there.
    const erp = await this.tenancy.withTenant(session.tenantId, (tx) => tx.erpConnection.findFirst({ where: { status: { not: 'disconnected' } }, select: { id: true } }));
    return { items, editable: erp === null };
  }

  @Get('check')
  async check(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, (tx) => this.catalog.check(tx), { timeoutMs: 60_000 });
  }

  @Get('trade')
  async trade(@CurrentSession() session: AuthenticatedSession) {
    return this.tenancy.withTenant(session.tenantId, (tx) => this.catalog.trade(tx));
  }

  @Get('items/:id')
  async getItem(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const item = await tx.catalogItem.findUnique({ where: { id } });
      if (!item) throw new AppError('NOT_FOUND', 'Catalog item not found', HttpStatus.NOT_FOUND);
      const aliases = await tx.skuAlias.findMany({ where: { catalog_item_id: id }, take: 50 });
      return { item, aliases };
    });
  }

  /** Items that fit where this one fits, in stock first, with every difference named (M12). */
  @Get('items/:id/substitutes')
  async getSubstitutes(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const target = await tx.catalogItem.findUnique({ where: { id } });
      if (!target) throw new AppError('NOT_FOUND', 'Catalog item not found', HttpStatus.NOT_FOUND);
      const settings = await tx.tenantSettings.findUnique({ where: { tenant_id: session.tenantId } });
      const pack = loadDefaultPack(settings?.vertical_pack ?? DEFAULT_PACK);
      const original = itemAttributes(target, pack);
      const candidates = await tx.catalogItem.findMany({
        where: {
          id: { not: target.id },
          is_active: true,
          ...(target.category_code ? { category_code: target.category_code } : {}),
        },
        orderBy: { sku: 'asc' },
        take: 20_000,
      });
      const items = candidates
        .flatMap((c) => {
          const differences = substituteDifferences(pack, original, itemAttributes(c, pack), [target.name, c.name]);
          return differences ? [{ item: c, differences, inStock: Number(c.qty_available_cache ?? 0) > 0 }] : [];
        })
        .sort((a, b) => Number(b.inStock) - Number(a.inStock) || a.differences.length - b.differences.length)
        .slice(0, 10);
      return {
        items: items.map(({ item, differences, inStock }) => ({
          ...item,
          inStock,
          differences,
          reason: [
            'Same size',
            differences.length ? differences.join(', ') : 'no other difference read',
            item.qty_available_cache === null ? 'stock not known' : inStock ? 'in stock' : 'out of stock',
          ].join(' · '),
        })),
      };
    });
  }

  @Patch('items/:id')
  @RequirePermission('rules:manage')
  async changeItem(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(ChangeItemSchema)) change: z.infer<typeof ChangeItemSchema>,
  ) {
    return this.catalog.changeItem({ tenantId: session.tenantId, userId: session.userId, itemId: id, change });
  }

  @Patch('items/:id/specs')
  @RequirePermission('rules:manage')
  async patchSpecs(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(PatchSpecsSchema)) body: z.infer<typeof PatchSpecsSchema>,
  ) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      return tx.catalogItem.update({
        where: { id },
        data: { specs_overrides: body.specsOverrides as object },
      });
    });
  }

  @Post('imports')
  @RequirePermission('admin:users')
  async createImport(
    @CurrentSession() session: AuthenticatedSession,
    @Body(new ZodValidationPipe(CreateImportSchema)) body: z.infer<typeof CreateImportSchema>,
  ) {
    return this.catalog.createImportFromCsv({
      tenantId: session.tenantId,
      userId: session.userId,
      csvText: body.csvText,
      mode: body.mode,
    });
  }

  @Get('imports/:id')
  async getImport(@CurrentSession() session: AuthenticatedSession, @Param('id') id: string) {
    return this.tenancy.withTenant(session.tenantId, async (tx) => {
      const imp = await tx.catalogImport.findUnique({ where: { id } });
      if (!imp) throw new AppError('NOT_FOUND', 'Import not found', HttpStatus.NOT_FOUND);
      return imp;
    });
  }

  @Post('imports/:id/confirm-mapping')
  @RequirePermission('admin:users')
  async confirmMapping(
    @CurrentSession() session: AuthenticatedSession,
    @Param('id') id: string,
    @Body(new ZodValidationPipe(ConfirmMappingSchema)) body: z.infer<typeof ConfirmMappingSchema>,
  ) {
    return this.catalog.confirmImportMapping({
      tenantId: session.tenantId,
      importId: id,
      mapping: body.mapping,
    });
  }
}

