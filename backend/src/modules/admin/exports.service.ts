import crypto from 'node:crypto';
import { Injectable } from '@nestjs/common';
import archiver from 'archiver';
import { PassThrough } from 'node:stream';
import { AuditService } from '../audit/audit.service.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService } from '../tenancy/tenancy.service.js';

function toCsv(rows: Array<Record<string, unknown>>): string {
  if (rows.length === 0) return '';
  const headers = Object.keys(rows[0]!);
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.join(','), ...rows.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\n');
}

@Injectable()
export class ExportsService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  async buildTenantExport(tenantId: string, requestedBy: string) {
    const exportId = crypto.randomUUID();
    const data = await this.tenancy.withTenant(tenantId, async (tx) => {
      const [customers, catalog, aliases, rules, quotations, quoteLines, auditEvents] =
        await Promise.all([
          tx.customer.findMany(),
          tx.catalogItem.findMany({
            select: {
              id: true,
              erp_item_id: true,
              sku: true,
              mpn: true,
              name: true,
              base_uom: true,
              list_price: true,
              standard_cost: true,
              is_active: true,
            },
          }),
          tx.skuAlias.findMany(),
          tx.customerPriceRule.findMany(),
          tx.quotation.findMany(),
          tx.quoteLine.findMany(),
          tx.auditEvent.findMany({ take: 10_000, orderBy: { at: 'desc' } }),
        ]);
      return { customers, catalog, aliases, rules, quotations, quoteLines, auditEvents };
    });

    const archive = archiver('zip', { zlib: { level: 9 } });
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));

    const done = new Promise<Buffer>((resolve, reject) => {
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      archive.on('error', reject);
    });
    archive.pipe(stream);

    archive.append(
      `Counterdesk Tenant Export\nExport ID: ${exportId}\nGenerated: ${new Date().toISOString()}\nFiles: customers.csv, catalog_items.csv, sku_aliases.csv, customer_price_rules.csv, quotations.csv, quote_lines.csv, audit_events.csv\n`,
      { name: 'README.txt' },
    );
    archive.append(toCsv(data.customers as unknown as Array<Record<string, unknown>>), { name: 'customers.csv' });
    archive.append(toCsv(data.catalog as unknown as Array<Record<string, unknown>>), { name: 'catalog_items.csv' });
    archive.append(toCsv(data.aliases as unknown as Array<Record<string, unknown>>), { name: 'sku_aliases.csv' });
    archive.append(toCsv(data.rules as unknown as Array<Record<string, unknown>>), { name: 'customer_price_rules.csv' });
    archive.append(toCsv(data.quotations as unknown as Array<Record<string, unknown>>), { name: 'quotations.csv' });
    archive.append(toCsv(data.quoteLines as unknown as Array<Record<string, unknown>>), { name: 'quote_lines.csv' });
    archive.append(toCsv(data.auditEvents as unknown as Array<Record<string, unknown>>), { name: 'audit_events.csv' });

    await archive.finalize();
    const zipBuf = await done;

    const fileKey = `exports/${tenantId}/${exportId}.zip`;
    await this.storage.putObject(fileKey, zipBuf, 'application/zip');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await this.tenancy.withTenant(tenantId, async (tx) => {
      await tx.exportJob.create({
        data: {
          id: exportId,
          tenant_id: tenantId,
          requested_by: requestedBy,
          status: 'completed',
          file_key: fileKey,
          expires_at: expiresAt,
        },
      });
      await this.audit.log(tx, {
        tenantId,
        actorType: 'user',
        actorId: requestedBy,
        action: 'export.created',
        entity: 'export',
        entityId: exportId,
      });
    });

    const downloadUrl = await this.storage.getPresignedGetUrl(fileKey, 24 * 60 * 60);
    return { exportId, status: 'completed', downloadUrl, expiresAt };
  }
}

