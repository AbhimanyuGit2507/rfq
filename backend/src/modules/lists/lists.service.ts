import { HttpStatus, Injectable } from '@nestjs/common';
import crypto from 'node:crypto';
import { sameUnit } from '@cd/contracts';
import { chunks } from '../../common/chunks.js';
import { AppError } from '../../common/errors.js';
import { AuditService } from '../audit/audit.service.js';
import { decodeText, parseCsvLines } from '../catalog/csv.js';
import { normId } from '../catalog/normalise.js';
import { StorageService } from '../storage/storage.service.js';
import { TenancyService, type TenantTx } from '../tenancy/tenancy.service.js';
import { SidecarClient } from '../understanding/sidecar.client.js';
import {
  type CustomerRecord,
  fromHeader,
  guessColumns,
  LIST_FIELDS,
  type ListKind,
  type PartNumberRecord,
  type PastQuoteRecord,
  type PriceRecord,
  type Problem,
  readList,
} from './list-reading.js';

const SAVE_MS = 120_000;
const SHOWN_PROBLEMS = 200;
/** After prices made by hand, which someone chose on purpose. */
const FILE_PRIORITY = 200;

export interface Saved {
  added: number;
  updated: number;
  /** Prices of an earlier file that this one does not have. */
  removed?: number;
}
interface Item {
  id: string;
  sku: string;
  name: string;
  description: string | null;
  base_uom: string;
  uom_conversions: unknown;
}

/** Reads lists a distributor keeps in a spreadsheet: customers, their prices, their part numbers, and quotes sent before. */
@Injectable()
export class ListsService {
  constructor(
    private readonly tenancy: TenancyService,
    private readonly storage: StorageService,
    private readonly sidecar: SidecarClient,
    private readonly audit: AuditService,
  ) {}

  async read(params: {
    tenantId: string;
    userId: string;
    kind: ListKind;
    name: string;
    content: string;
    columns?: Record<string, number | null>;
    save: boolean;
    /** Gives the rows of a file of past quotes back, without saving either. */
    keepRecords?: boolean;
  }) {
    const rows = fromHeader(params.kind, await this.rowsOf(params.tenantId, params.name, Buffer.from(params.content, 'base64')));
    if (rows.length < 2) {
      throw new AppError('VALIDATION_FAILED', 'The file needs a first row with column names and at least one row under it', HttpStatus.BAD_REQUEST);
    }
    const headers = rows[0]!;
    const columns = params.columns ?? guessColumns(params.kind, headers);
    const read = readList(params.kind, rows, columns);
    if (params.save && read.missing.length > 0) {
      throw new AppError('VALIDATION_FAILED', `Choose the column for: ${read.missing.join(', ')}`, HttpStatus.BAD_REQUEST);
    }

    const problems = [...read.problems];
    let records: unknown[] = read.records;
    let saved: Saved | null = null;
    const notes: string[] = [];
    if (records.length > 0) {
      await this.tenancy.withTenant(
        params.tenantId,
        async (tx) => {
          if (params.kind === 'customers') {
            const reps = await this.repsWeKnow(tx, records as CustomerRecord[], notes);
            if (params.save) saved = await this.saveCustomers(tx, params.tenantId, records as CustomerRecord[], reps);
          } else if (params.kind === 'prices') {
            const known = await this.pricesWeKnow(tx, records as PriceRecord[], problems);
            records = known;
            const ending = await this.pricesEnding(tx, known);
            const forAll = known.filter((r) => !r.customerId).length;
            if (!params.save && forAll > 0) {
              notes.push(
                (columns.customer ?? null) === null
                  ? 'No column is chosen for the customer, so these prices are for every customer. If they belong to some customers only, choose the column that names them.'
                  : `${forAll === 1 ? '1 price names' : `${forAll} prices name`} no customer and will be used for every customer.`,
              );
            }
            if (!params.save && ending > 0) {
              notes.push(
                `${ending === 1 ? '1 price from an earlier file is' : `${ending} prices from an earlier file are`} not in this one and will be removed. A file replaces the whole earlier price list of each customer in it.`,
              );
            }
            if (params.save) saved = { ...(await this.savePrices(tx, params.tenantId, known)), ...(ending > 0 ? { removed: ending } : {}) };
          } else if (params.kind === 'part_numbers') {
            const known = await this.partNumbersWeKnow(tx, records as PartNumberRecord[], problems);
            records = known;
            if (params.save) saved = await this.savePartNumbers(tx, params.tenantId, known);
          }
          if (saved) {
            await this.audit.log(tx, {
              tenantId: params.tenantId,
              actorType: 'user',
              actorId: params.userId,
              action: 'list.import',
              entity: 'list',
              entityId: params.kind,
              after: { file: params.name, ...(saved as Saved), leftOut: problems.length },
            });
          }
        },
        { timeoutMs: SAVE_MS },
      );
    }

    problems.sort((a, b) => a.row - b.row);
    return {
      headers,
      sample: rows.slice(1, 6),
      fields: LIST_FIELDS[params.kind].map(({ key, label, needed }) => ({ key, label, needed: Boolean(needed) })),
      columns,
      missing: read.missing,
      ready: records.length,
      problems: problems.slice(0, SHOWN_PROBLEMS),
      problemCount: problems.length,
      notes,
      saved: saved as Saved | null,
      ...(params.kind === 'past_quotes' && (params.save || params.keepRecords) ? { records: records as PastQuoteRecord[] } : {}),
    };
  }

  async asCsv(tenantId: string, name: string, content: string): Promise<string> {
    const cell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);
    return (await this.rowsOf(tenantId, name, Buffer.from(content, 'base64'))).map((r) => r.map((c) => cell(c ?? '')).join(',')).join('\n');
  }

  /** The cells of a CSV or Excel file. */
  async rowsOf(tenantId: string, name: string, data: Buffer): Promise<string[][]> {
    const type = /\.([a-z]+)$/i.exec(name)?.[1]?.toLowerCase();
    if (type === 'csv' || type === 'txt') return parseCsvLines(decodeText(data));
    if (type !== 'xlsx' && type !== 'xls') {
      throw new AppError('VALIDATION_FAILED', 'Choose a CSV or an Excel file', HttpStatus.BAD_REQUEST);
    }
    const id = crypto.randomUUID();
    const key = `imports/${tenantId}/${id}.${type}`;
    await this.storage.putObject(key, data, 'application/octet-stream');
    try {
      const doc = await this.sidecar
        .parseAttachment({ attachmentId: id, url: await this.storage.getPresignedGetUrl(key, 300), filename: `list.${type}`, mimeType: 'application/octet-stream' })
        .catch((err: Error) => {
          throw err.name === 'FinalError' || /damaged/.test(err.message)
            ? new AppError('VALIDATION_FAILED', 'The Excel file could not be read. Save it again, or as CSV', HttpStatus.BAD_REQUEST)
            : err;
        });
      // A workbook can carry notes on other sheets. The list is the longest table.
      const table = [...doc.tables].sort((a, b) => b.rows.length - a.rows.length)[0];
      if (!table) return [];
      return table.headerRowIndex === null ? table.rows : [table.headers, ...table.rows];
    } finally {
      await this.storage.deleteObject(key);
    }
  }

  /** Reps by email or by name. A name two people share, or nobody has, is said and left out; the customer is still added. */
  private async repsWeKnow(tx: TenantTx, records: CustomerRecord[], notes: string[]): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const named = [...new Set(records.flatMap((r) => (r.rep ? [r.rep.toLowerCase()] : [])))];
    if (!named.length) return found;
    const people = await tx.user.findMany({ where: { status: { not: 'disabled' }, role: { not: 'readonly' } }, select: { id: true, name: true, email: true } });
    const unknown: string[] = [];
    for (const n of named) {
      const same = people.filter((p) => p.email === n || p.name.toLowerCase() === n);
      if (same.length === 1) found.set(n, same[0]!.id);
      else unknown.push(records.find((r) => r.rep?.toLowerCase() === n)!.rep!);
    }
    if (unknown.length) {
      const shown = unknown.slice(0, 5).join(', ') + (unknown.length > 5 ? ` and ${unknown.length - 5} more` : '');
      notes.push(`No single person here goes by: ${shown}. Their customers are added without a rep. Invite them first, or choose the rep on the customer’s page.`);
    }
    return found;
  }

  private async saveCustomers(tx: TenantTx, tenantId: string, records: CustomerRecord[], reps: Map<string, string>): Promise<Saved> {
    const total = { added: 0, updated: 0 };
    for (const part of chunks(records)) {
      const rows = await tx.$queryRaw<Array<{ id: string; number: string; added: boolean }>>`
        INSERT INTO public.customers (tenant_id, erp_customer_id, name, email_domains, price_level, terms, credit_limit_cache, owner_user_id)
        SELECT ${tenantId}::uuid, r.number, r.name, r.domains, r."priceLevel", r.terms, r."creditLimit", r.owner
        FROM jsonb_to_recordset(${JSON.stringify(part.map((c) => ({ ...c, owner: reps.get(c.rep?.toLowerCase() ?? '') ?? null })))}::jsonb)
          AS r(number text, name text, domains text[], "priceLevel" text, terms text, "creditLimit" numeric, owner uuid)
        ON CONFLICT (tenant_id, erp_customer_id) DO UPDATE SET
          name = EXCLUDED.name,
          email_domains = ARRAY(SELECT DISTINCT d FROM unnest(customers.email_domains || EXCLUDED.email_domains) d ORDER BY d),
          price_level = coalesce(EXCLUDED.price_level, customers.price_level),
          terms = coalesce(EXCLUDED.terms, customers.terms),
          credit_limit_cache = coalesce(EXCLUDED.credit_limit_cache, customers.credit_limit_cache),
          owner_user_id = coalesce(EXCLUDED.owner_user_id, customers.owner_user_id),
          is_active = true, updated_at = now()
        RETURNING id, erp_customer_id AS number, (xmax = 0) AS added
      `;
      total.added += rows.filter((r) => r.added).length;
      total.updated += rows.filter((r) => !r.added).length;
      const idOf = new Map(rows.map((r) => [r.number, r.id]));
      const contacts = part.flatMap((c) => c.emails.map((email) => ({ customer: idOf.get(c.number)!, email })));
      await tx.$executeRaw`
        INSERT INTO public.customer_contacts (tenant_id, customer_id, email_norm)
        SELECT DISTINCT ON (r.email) ${tenantId}::uuid, r.customer, r.email
        FROM jsonb_to_recordset(${JSON.stringify(contacts)}::jsonb) AS r(customer uuid, email text)
        WHERE NOT EXISTS (SELECT 1 FROM public.customer_contacts c WHERE c.email_norm = r.email)
      `;
    }
    return total;
  }

  /** Customers by their number, or by their name where the number is one only the ERP knows. */
  async customersOf(tx: TenantTx, named: Array<string | null>): Promise<(text: string) => string | undefined> {
    const wanted = [...new Set(named.flatMap((n) => (n ? [n.toLowerCase()] : [])))];
    const rows = await tx.$queryRaw<Array<{ id: string; number: string; name: string }>>`
      SELECT id, lower(erp_customer_id) AS number, lower(name) AS name FROM public.customers
      WHERE is_active AND (lower(erp_customer_id) = ANY(${wanted}::text[]) OR lower(name) = ANY(${wanted}::text[]))
    `;
    const byNumber = new Map(rows.map((r) => [r.number, r.id]));
    const byName = new Map<string, string | undefined>();
    for (const r of rows) byName.set(r.name, byName.has(r.name) ? undefined : r.id);
    return (text) => byNumber.get(text.toLowerCase()) ?? byName.get(text.toLowerCase());
  }

  /** Items by our number, or by the maker's number where only one item has it. */
  async itemsOf(tx: TenantTx, named: string[]): Promise<(text: string) => Item | undefined> {
    const wanted = [...new Set(named.map(normId))];
    const rows = await tx.$queryRaw<Array<Item & { sku_norm: string; mpn_norm: string | null }>>`
      SELECT id, sku, name, description, base_uom, uom_conversions, sku_norm, mpn_norm FROM public.catalog_items
      WHERE is_active AND (sku_norm = ANY(${wanted}::text[]) OR mpn_norm = ANY(${wanted}::text[]))
    `;
    const index = (key: 'sku_norm' | 'mpn_norm') => {
      const map = new Map<string, Item | undefined>();
      for (const r of rows) {
        const value = r[key];
        if (value) map.set(value, map.has(value) ? undefined : r);
      }
      return map;
    };
    const [bySku, byMpn] = [index('sku_norm'), index('mpn_norm')];
    return (text) => bySku.get(normId(text)) ?? byMpn.get(normId(text));
  }

  private async pricesWeKnow(tx: TenantTx, records: PriceRecord[], problems: Problem[]) {
    const customerOf = await this.customersOf(tx, records.map((r) => r.customer));
    const itemOf = await this.itemsOf(tx, records.map((r) => r.item));
    return records.flatMap((r) => {
      const item = itemOf(r.item);
      const customerId = r.customer ? customerOf(r.customer) : null;
      const units = item ? [item.base_uom, ...(item.uom_conversions as Array<{ uom: string }>).map((c) => c.uom)].map((u) => u.toUpperCase()) : [];
      const uom = r.uom ?? item?.base_uom ?? '';
      const wrong = !item
        ? `${r.item} is not in the catalog`
        : customerId === undefined
          ? `Customer ${r.customer} is not known. Add the customer list first`
          : !units.some((u) => sameUnit(u, uom))
            ? `${r.item} is not sold by ${uom}. Known units: ${[...new Set(units)].join(', ')}`
            : null;
      if (wrong) {
        problems.push({ row: r.row, message: wrong });
        return [];
      }
      return [{ ...r, uom, itemId: item!.id, customerId: customerId ?? null }];
    });
  }

  /** How many prices of an earlier file end because this one, for the same customers, does not have them. */
  private async pricesEnding(tx: TenantTx, records: Awaited<ReturnType<ListsService['pricesWeKnow']>>): Promise<number> {
    const customers = [...new Set(records.flatMap((r) => (r.customerId ? [r.customerId] : [])))];
    const before = await tx.customerPriceRule.findMany({
      where: { source: 'FILE_IMPORT', OR: [{ customer_id: { in: customers } }, ...(records.some((r) => !r.customerId) ? [{ customer_id: null }] : [])] },
      select: { customer_id: true, catalog_item_id: true },
    });
    const kept = new Set(records.map((r) => `${r.customerId ?? ''} ${r.itemId}`));
    return before.filter((b) => !kept.has(`${b.customer_id ?? ''} ${b.catalog_item_id}`)).length;
  }

  private async savePrices(tx: TenantTx, tenantId: string, records: Awaited<ReturnType<ListsService['pricesWeKnow']>>): Promise<Saved> {
    if (records.length === 0) return { added: 0, updated: 0 };
    const customers = [...new Set(records.flatMap((r) => (r.customerId ? [r.customerId] : [])))];
    const everyone = records.some((r) => !r.customerId);
    const before = await tx.$queryRaw<Array<{ key: string }>>`
      DELETE FROM public.customer_price_rules
      WHERE source = 'FILE_IMPORT' AND (customer_id = ANY(${customers}::uuid[]) OR (${everyone} AND customer_id IS NULL))
      RETURNING coalesce(customer_id::text, '') || ' ' || catalog_item_id AS key
    `;
    const had = new Set(before.map((b) => b.key));
    for (const part of chunks(records)) {
      await tx.customerPriceRule.createMany({
        data: part.map((r) => ({
          tenant_id: tenantId,
          customer_id: r.customerId,
          catalog_item_id: r.itemId,
          ...(r.breaks.length === 1 && Number(r.breaks[0]!.min) <= 1
            ? { rule_type: 'FIXED_PRICE', rule_payload: { unit_price: r.breaks[0]!.price, uom: r.uom } }
            : { rule_type: 'QTY_BREAK', rule_payload: { uom: r.uom, breaks: r.breaks.map((b) => ({ min_qty: b.min, unit_price: b.price })) } }),
          priority: FILE_PRIORITY,
          effective_from: r.from ? new Date(r.from) : null,
          effective_to: r.to ? new Date(r.to) : null,
          source: 'FILE_IMPORT',
        })),
      });
    }
    const updated = records.filter((r) => had.has(`${r.customerId ?? ''} ${r.itemId}`)).length;
    return { added: records.length - updated, updated };
  }

  private async partNumbersWeKnow(tx: TenantTx, records: PartNumberRecord[], problems: Problem[]) {
    const customerOf = await this.customersOf(tx, records.map((r) => r.customer));
    const itemOf = await this.itemsOf(tx, records.map((r) => r.item));
    const seen = new Set<string>();
    return records.flatMap((r) => {
      const [item, customerId, norm] = [itemOf(r.item), customerOf(r.customer), normId(r.theirs)];
      const wrong = !item
        ? `${r.item} is not in the catalog`
        : !customerId
          ? `Customer ${r.customer} is not known. Add the customer list first`
          : !norm || seen.has(`${customerId} ${norm}`)
            ? `${r.theirs} is in the list twice for this customer`
            : null;
      if (wrong) {
        problems.push({ row: r.row, message: wrong });
        return [];
      }
      seen.add(`${customerId} ${norm}`);
      return [{ customerId: customerId!, itemId: item!.id, norm, raw: r.theirs }];
    });
  }

  private async savePartNumbers(tx: TenantTx, tenantId: string, records: Array<{ customerId: string; itemId: string; norm: string; raw: string }>): Promise<Saved> {
    const total = { added: 0, updated: 0 };
    for (const part of chunks(records)) {
      const rows = await tx.$queryRaw<Array<{ added: boolean }>>`
        INSERT INTO public.customer_part_numbers (tenant_id, customer_id, part_number_norm, part_number_raw, catalog_item_id, source)
        SELECT ${tenantId}::uuid, r."customerId", r.norm, r.raw, r."itemId", 'LIST'
        FROM jsonb_to_recordset(${JSON.stringify(part)}::jsonb) AS r("customerId" uuid, "itemId" uuid, norm text, raw text)
        ON CONFLICT (tenant_id, customer_id, part_number_norm)
          DO UPDATE SET catalog_item_id = EXCLUDED.catalog_item_id, part_number_raw = EXCLUDED.part_number_raw, source = 'LIST', updated_at = now()
        RETURNING (xmax = 0) AS added
      `;
      total.added += rows.filter((r) => r.added).length;
      total.updated += rows.filter((r) => !r.added).length;
    }
    return total;
  }
}
