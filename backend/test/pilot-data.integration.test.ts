import crypto from 'node:crypto';
import type { QbdBenchState } from '@cd/connectors';
import pg from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rolesWithDefaultPassword } from '../src/common/default-passwords.js';
import { ExportsService, NOT_EXPORTED } from '../src/modules/admin/exports.service.js';
import { MaintenanceProcessor } from '../src/modules/admin/maintenance.processor.js';
import { ErpService } from '../src/modules/erp/erp.service.js';
import { ErpSyncProcessor } from '../src/modules/erp/erp-sync.processor.js';
import { PlatformService } from '../src/modules/platform/platform.service.js';
import { StorageService } from '../src/modules/storage/storage.service.js';
import { TenancyService, type TenantTx } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

let s: Stack;
let db: pg.Client;
const inTenant = <T>(fn: (tx: TenantTx) => Promise<T>) => s.get(TenancyService).withTenant(TENANT, fn);
const until = async <T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> => {
  for (let i = 0; i < 100; i++) {
    const v = await read();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Timed out');
};

/** Reads a ZIP without trusting the library that wrote it. */
async function unzip(url: string): Promise<Map<string, Buffer>> {
  const { inflateRawSync } = await import('node:zlib');
  const buf = Buffer.from(await (await fetch(url)).arrayBuffer());
  const end = buf.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  const files = new Map<string, Buffer>();
  let at = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    const [method, size] = [buf.readUInt16LE(at + 10), buf.readUInt32LE(at + 20)];
    const [nameLen, extraLen, commentLen, local] = [buf.readUInt16LE(at + 28), buf.readUInt16LE(at + 30), buf.readUInt16LE(at + 32), buf.readUInt32LE(at + 42)];
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    files.set(buf.toString('utf8', at + 46, at + 46 + nameLen), method === 8 ? inflateRawSync(raw) : raw);
    at += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

const item = (erpItemId: string, sku: string, name: string, listPrice: string) => ({
  erpItemId,
  sku,
  name,
  baseUom: 'EA',
  uomConversions: [{ uom: 'EA', factor: '1', sellable: true }],
  listPrice,
  standardCost: '0.55',
  qtyOnHand: '900',
  qtyAvailable: '900',
  isActive: true,
});
const qb: QbdBenchState = {
  online: true,
  items: [item('QB-1', 'HB-050-13-200-304', 'HEX BOLT 1/2-13 x 2 304 STAINLESS STEEL', '1.25')],
  customers: [{ erpCustomerId: 'C-1', name: 'Buyer Co', emailDomains: ['customer.test'], priceLevel: 'Contractor', isActive: true }],
  pricesByLevel: { Contractor: { 'QB-1': '1.10', 'QB-GONE': '0.01' } },
  docs: [],
};

beforeAll(async () => {
  s = await startStack();
  db = new pg.Client({ connectionString: s.adminDbUrl });
  await db.connect();
});
afterAll(async () => {
  await db?.end();
  await s?.close();
});

it('notices when a database role still has its published password', async () => {
  expect(await rolesWithDefaultPassword(s.adminDbUrl)).toEqual([]);
  const { rows } = await db.query(`SELECT rolpassword FROM pg_authid WHERE rolname = 'cd_migrator'`);
  await db.query(`ALTER ROLE cd_migrator PASSWORD 'cd_migrator_dev_password'`);
  expect(await rolesWithDefaultPassword(s.adminDbUrl)).toEqual(['cd_migrator']);
  await db.query(`ALTER ROLE cd_migrator PASSWORD ${pg.escapeLiteral(rows[0].rolpassword as string)}`);
});

describe('keeping up with QuickBooks', () => {
  const syncs = () => inTenant((tx) => tx.syncRun.findMany({ orderBy: { started_at: 'asc' } }));
  const age = (hours: number) =>
    inTenant((tx) => tx.syncCursor.updateMany({ data: { last_success_at: new Date(Date.now() - hours * 3_600_000) } }));

  it('reads items, customers and prices right after connecting, and again when they are an hour old', async () => {
    s.get(ErpService).setBenchState(TENANT, qb);
    await s.api('post', '/v1/erp/connect/qbd_conductor', { credentials: { conductorApiKey: 'k', endUserId: 'e' } }).expect(201);
    const first = await until(syncs, (r) => r.length === 3 && r.every((x) => x.status === 'success'));
    expect(first.map((r) => `${r.entity} ${r.mode}`)).toEqual(['catalog full', 'customers full', 'price_rules full']);
    const rules = await inTenant((tx) => tx.customerPriceRule.findMany());
    expect(rules.map((r) => r.rule_payload)).toEqual([{ level: 'Contractor', unit_price: '1.10' }]);

    const sync = s.get(ErpSyncProcessor);
    await sync.syncTenant(TENANT);
    expect(await syncs()).toHaveLength(3);

    await age(2);
    qb.pricesByLevel = { Contractor: { 'QB-1': '1.05' } };
    await sync.syncTenant(TENANT);
    expect((await syncs()).slice(3).map((r) => `${r.entity} ${r.mode}`)).toEqual(['catalog delta', 'customers delta', 'price_rules full']);
    const res = await s.api('get', '/v1/erp/sync-runs').expect(200);
    expect(res.body.lastSuccess).toHaveLength(3);
  });

  it('takes over the customers and items that were here before the ERP was connected', async () => {
    const [byFile, fromOldErp] = await inTenant((tx) =>
      Promise.all([
        tx.customer.create({ data: { tenant_id: TENANT, erp_customer_id: 'FILE-7', name: 'Harbor  marine', email_domains: ['harbor.test'] } }),
        tx.catalogItem.create({ data: { tenant_id: TENANT, erp_item_id: 'OLD-ERP-9', sku: 'LW-050', sku_norm: 'LW050', name: 'Lock washer 1/2' } }),
      ]),
    );
    qb.customers.push({ erpCustomerId: 'C-7', name: 'Harbor Marine', emailDomains: ['yard.harbor.test'], isActive: true });
    qb.items.push(item('QB-9', 'LW-050', 'LOCK WASHER 1/2 STAINLESS STEEL', '0.10'));
    for (const entity of ['customers', 'catalog']) await s.api('post', '/v1/erp/sync', { entity, mode: 'full' }).expect(201);

    const harbor = await inTenant((tx) => tx.customer.findMany({ where: { name: { contains: 'arbor' } } }));
    expect(harbor).toMatchObject([{ id: byFile.id, erp_customer_id: 'C-7' }]);
    expect(harbor[0]!.email_domains.sort()).toEqual(['harbor.test', 'yard.harbor.test']);
    const washers = await inTenant((tx) => tx.catalogItem.findMany({ where: { sku_norm: 'LW050' } }));
    expect(washers).toMatchObject([{ id: fromOldErp.id, erp_item_id: 'QB-9', sku: 'LW-050', is_active: true }]);
  });

  it('takes turns when two updates are asked for at once', async () => {
    qb.items.push(item('QB-2', 'HB-050-13-300-304', 'HEX BOLT 1/2-13 x 3 304 STAINLESS STEEL', '1.60'));
    const both = await Promise.all([1, 2].map(() => s.api('post', '/v1/erp/sync', { entity: 'catalog', mode: 'full' })));
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect(await inTenant((tx) => tx.catalogItem.count({ where: { erp_item_id: 'QB-2' } }))).toBe(1);
  });

  it('quotes the customer’s price level while QuickBooks is off, and waits for it to come back', async () => {
    qb.online = false;
    await age(2);
    const before = (await syncs()).length;
    await s.get(ErpSyncProcessor).syncTenant(TENANT);
    await s.get(ErpSyncProcessor).syncTenant(TENANT);
    expect((await syncs()).length - before).toBeLessThanOrEqual(1);

    const res = await s.quoteFor({ from: 'dana@customer.test', subject: 'RFQ', body: 'Please quote:\n=100 ea 1/2-13 x 2 hex bolt 304 stainless' });
    const line = res.version.lines[0];
    expect(Number(line.unit_price)).toBe(1.05);
    expect(line.price_explanation).toContain('Contractor');

    qb.online = true;
    await s.get(ErpSyncProcessor).syncTenant(TENANT);
    expect((await syncs()).at(-1)).toMatchObject({ entity: 'price_rules', status: 'success' });
  });
});

describe('all data of a workspace', () => {
  it('can be downloaded, with exact amounts and the original files, without keys', async () => {
    await inTenant((tx) => tx.customer.create({ data: { tenant_id: TENANT, erp_customer_id: 'X', name: '=HYPERLINK("http://x")' } }));
    const asked = (await s.api('post', '/v1/exports').expect(201)).body;
    const done = await until(
      async () => (await s.api('get', `/v1/exports/${asked.exportId}`).expect(200)).body,
      (e) => e.status !== 'pending' && e.status !== 'processing',
    );
    expect(done.status).toBe('completed');
    const files = await unzip(done.downloadUrl);
    const text = (name: string) => files.get(name)?.toString('utf8') ?? '';

    const { rows } = await db.query<{ t: string }>(
      `SELECT DISTINCT c.table_name AS t FROM information_schema.columns c JOIN information_schema.tables b USING (table_schema, table_name)
       WHERE c.table_schema = 'public' AND c.column_name = 'tenant_id' AND b.table_type = 'BASE TABLE'`,
    );
    const expected = rows.map((r) => r.t).filter((t) => !(t in NOT_EXPORTED));
    expect([...files.keys()].filter((f) => f.startsWith('data/')).sort()).toEqual(expected.map((t) => `data/${t}.csv`).sort());

    expect(text('data/quote_lines.csv')).toContain('1.050000');
    expect(text('data/customers.csv')).toContain(`"'=HYPERLINK(""http://x"")"`);
    expect(text('data/erp_connections.csv').split('\n')[0]).not.toContain('credentials');
    expect(text('data/buyer_quote_links.csv').split('\n')[0]).not.toContain('hash');
    const mail = [...files.keys()].find((f) => f.startsWith('emails/'));
    expect(files.get(mail!)?.toString()).toContain('Subject: RFQ');

    // The file goes when its link does.
    const key = (await inTenant((tx) => tx.exportJob.findUniqueOrThrow({ where: { id: asked.exportId } }))).file_key!;
    await inTenant((tx) => tx.exportJob.update({ where: { id: asked.exportId }, data: { expires_at: new Date(Date.now() - 1000) } }));
    expect((await s.api('get', `/v1/exports/${asked.exportId}`).expect(200)).body.downloadUrl).toBeNull();
    await s.get(ExportsService).cleanUp(TENANT);
    expect(await s.get(StorageService).getObjectStream(key)).toBeNull();
  });

  it('is deleted after a week in which it can be called off, and nobody else’s is touched', async () => {
    const other = crypto.randomUUID();
    await s.get(PlatformService).createTenant({ id: other, slug: 'other', name: 'Other' });
    await s.get(TenancyService).withTenant(other, (tx) => tx.customer.create({ data: { tenant_id: other, erp_customer_id: 'O', name: 'Other customer' } }));
    await s.get(StorageService).putObject(`att/${other}/keep.txt`, 'keep', 'text/plain');
    // A sent quote is locked against changes; the workspace it belongs to can still be deleted.
    await inTenant((tx) => tx.quoteVersion.updateMany({ data: { frozen_at: new Date(), status: 'sent' } }));

    const ask = (name: string, password: string) => s.api('post', '/v1/workspace/deletion', { name, password });
    await ask('Acme', 'PassA12345!').expect(400);
    await ask('Acme Fasteners', 'wrong').expect(403);
    await ask('Acme Fasteners', 'PassA12345!').expect(201);
    await ask('Acme Fasteners', 'PassA12345!').expect(409);
    expect((await s.api('get', '/v1/auth/me').expect(200)).body.workspace.deleteAfter).toBeTruthy();
    await s.api('delete', '/v1/workspace/deletion').expect(200);
    await s.api('delete', '/v1/workspace/deletion').expect(409);
    expect((await s.api('get', '/v1/auth/me').expect(200)).body.workspace.deleteAfter).toBeNull();
    await ask('Acme Fasteners', 'PassA12345!').expect(201);

    const maintenance = s.get(MaintenanceProcessor);
    await maintenance.deleteDueWorkspaces();
    await expect(s.get(PlatformService).removeTenantRows(TENANT)).rejects.toThrow(/not due/);
    await s.api('get', '/v1/auth/me').expect(200);

    await db.query(`UPDATE platform.tenants SET delete_after = now() - interval '2 hours' WHERE id = $1`, [TENANT]);
    await maintenance.deleteDueWorkspaces(); // closes it
    await s.api('get', '/v1/auth/me').expect(401);
    const count = async (id: string) => {
      const { rows } = await db.query<{ s: string; t: string }>(
        `SELECT table_schema AS s, table_name AS t FROM information_schema.columns JOIN information_schema.tables USING (table_schema, table_name)
         WHERE column_name = 'tenant_id' AND table_schema IN ('public', 'platform') AND table_type = 'BASE TABLE'`,
      );
      const left: string[] = [];
      for (const { s: schema, t } of rows) {
        const n = await db.query(`SELECT 1 FROM ${schema}.${t} WHERE tenant_id = $1 LIMIT 1`, [id]);
        if (n.rowCount) left.push(t);
      }
      return left;
    };
    expect((await count(TENANT)).length).toBeGreaterThan(15);
    await maintenance.deleteDueWorkspaces(); // removes it
    expect(await count(TENANT)).toEqual([]);
    const { rows } = await db.query(`SELECT name, status, deleted_at FROM platform.tenants WHERE id = $1`, [TENANT]);
    expect(rows[0]).toMatchObject({ name: 'Deleted workspace', status: 'deleting', deleted_at: expect.any(Date) });
    expect(await s.get(StorageService).deleteTenantObjects(TENANT)).toBe(0);
    await request(s.app.getHttpServer()).post('/v1/auth/login').send({ email: 'admin@acme.test', password: 'PassA12345!' }).expect(401);

    expect(await count(other)).toContain('customers');
    expect(await s.get(StorageService).getObjectStream(`att/${other}/keep.txt`)).not.toBeNull();
    await maintenance.deleteDueWorkspaces();
  });
});
