import crypto from 'node:crypto';
import request from 'supertest';
import { REDIS_ANSWER_MS } from '../src/common/redis-connection.js';
import { MaintenanceProcessor } from '../src/modules/admin/maintenance.processor.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TenancyService } from '../src/modules/tenancy/tenancy.service.js';
import { type Stack, TENANT, startStack } from './harness.js';

let s: Stack;

const CATALOG = [
  'erp_item_id,sku,name,stock_uom,list_price,standard_cost',
  'I1,HB-050-13-200-304,HEX BOLT 1/2-13 x 2 304 STAINLESS STEEL,EA,1.25,0.55',
  'I2,HN-050-13-304,HEX NUT 1/2-13 304 STAINLESS STEEL,EA,0.40,0.15',
].join('\n');

const BOLT = 'HB-050-13-200-304';
const NUT = 'HN-050-13-304';

const inTenant: TenancyService['withTenant'] = (t, fn) => s.get(TenancyService).withTenant(t, fn);

/** Delivers an email exactly as written, and waits until it is a request that was read. */
async function read(mime: string | Buffer, waitMs = 20_000) {
  const id = `<${crypto.randomUUID()}@test>`;
  const raw = Buffer.concat([Buffer.from(`Message-ID: ${id}\r\n`), Buffer.from(mime)]).toString('base64');
  const recipient = (await inTenant(TENANT, (tx) => tx.mailbox.findFirstOrThrow({ where: { kind: 'redirect' } }))).intake_address;
  await request(s.app.getHttpServer())
    .post('/v1/webhooks/inbound-mail')
    .set('X-Webhook-Signature', crypto.createHmac('sha256', 'test-webhook-secret').update(`${recipient}|${raw}`).digest('hex'))
    .send({ recipient, rawMimeBase64: raw })
    .expect(200);
  for (const until = Date.now() + waitMs; Date.now() < until; ) {
    const rfq = await inTenant(TENANT, (tx) =>
      tx.rfq.findFirst({
        where: { message: { external_message_id: id }, stage: 'notify.draft' },
        include: { lines: { orderBy: { line_no: 'asc' } }, message: true },
      }),
    );
    if (rfq) {
      const quote = (await s.api('get', `/v1/rfqs/${rfq.id}`).expect(200)).body.quote;
      return { ...rfq, codes: quote.version.exceptions.map((e: { code: string }) => e.code) as string[], quote };
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('The email was not read');
}
const headers = (more: string[] = []) =>
  ['From: Jo <jo@odd.test>', 'To: quotes@acme.test', `Subject: Request ${crypto.randomUUID()}`, ...more].join('\r\n');
const withFile = (file: string[]) =>
  [headers(['MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="b"']), '', '--b', 'Content-Type: text/plain', '', 'Please see the file', '--b', ...file, '--b--', ''].join('\r\n');
const items = (r: Awaited<ReturnType<typeof read>>) =>
  r.quote.version.lines.map((l: { qty: string; sku_snapshot: string }) => `${Number(l.qty)} ${l.sku_snapshot}`) as string[];

beforeAll(async () => {
  s = await startStack();
  await s.importCatalog(CATALOG);
});
afterAll(async () => s?.close());

describe('input nobody planned for', () => {
  it('says what is wrong with a field, and not only that something is', async () => {
    const message = async (method: 'post' | 'patch', url: string, body: object) => (await s.api(method, url, body).expect(400)).body.error.message as string;
    expect(await message('post', '/v1/customers', { name: 'Acme' })).toBe('Fill in the customer number');
    expect(await message('patch', '/v1/settings', { quoteValidityDays: 900 })).toBe('Quote validity days: 365 at most');
    expect(await message('patch', '/v1/settings', { branding: { companyName: 'x'.repeat(3000) } })).toBe('Company name: 2000 characters at most');
    expect(await message('patch', '/v1/settings', { branding: { logoDataUrl: 'data:image/gif;base64,AAAA' } })).toBe('The logo has to be a PNG or JPEG picture');
  });

  it('saves a text without the characters a database cannot hold', async () => {
    const made = await s.api('post', '/v1/customers', { erpCustomerId: 'N-1', name: 'Nor\u0000th \ud800Bolt' }).expect(201);
    expect(made.body.name).toBe('North \ufffdBolt');
  });

  it('answers a broken address as not found or as wrong, never as a fault of ours', async () => {
    await s.api('get', '/v1/quotes/%00').expect(400);
    await s.api('get', '/v1/rfqs?search=%00').expect(200);
    await s.api('get', '/v1/search?q=bolt&q=nut').expect(200);
    await s.api('get', '/v1/catalog/search?q[a]=bolt').expect(200);
    await s.api('post', `/v1/rfqs/${crypto.randomUUID()}/close`).expect(404);
  });

  it('says that a customer or supplier number is taken', async () => {
    const twice = async (url: string, body: object) => {
      await s.api('post', url, body).expect(201);
      return (await s.api('post', url, body).expect(409)).body.error.message as string;
    };
    expect(await twice('/v1/customers', { erpCustomerId: 'C-1', name: 'One' })).toBe('There is already a customer with number C-1');
    expect(await twice('/v1/vendors', { erpVendorId: 'V-1', name: 'One' })).toBe('There is already a supplier with number V-1');
  });

  it('refuses a number that is too large to keep', async () => {
    await s.api('post', '/v1/customers', { erpCustomerId: 'C-2', name: 'Two', creditLimit: '99999999999999999999' }).expect(400);
    await s.api('post', '/v1/customers', { erpCustomerId: 'C-2', name: 'Two', creditLimit: 'a lot' }).expect(400);
  });

  it('does not take a setting that would stop every later request', async () => {
    await s.api('patch', '/v1/settings', { verticalPack: 'plumbing' }).expect(400);
    await s.api('patch', '/v1/settings', { defaultFreight: { mode: 'sometimes' } }).expect(400);
    await s.api('get', '/v1/catalog/search?q=bolt').expect(200);
    const kept = await s.get(TenancyService).withTenant(TENANT, (tx) => tx.tenantSettings.findUniqueOrThrow({ where: { tenant_id: TENANT } }));
    expect(kept).toMatchObject({ vertical_pack: 'fasteners', default_freight: null });
  });
});

describe('emails nobody planned for', () => {
  it('reads one with a zero character in it', async () => {
    const r = await read(`${headers()}\r\n\r\nPlease quote\u0000\r\n5 ea ${BOLT}\r\n`);
    expect(r.lines).toHaveLength(1);
  });

  it('reads a file whose name is longer than storage allows', async () => {
    const name = `${'f'.repeat(400)}.csv`;
    const r = await read(withFile([`Content-Type: text/csv; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, '', `Qty,UOM,Part\n5,EA,${BOLT}`]));
    expect(r.lines).toHaveLength(1);
  });

  it('goes by the day it came in, whatever the sender wrote', async () => {
    const today = new Date().toISOString().slice(0, 10);
    for (const date of ['Thu, 01 Jan 1970 00:00:00 +0000', 'Thu, 01 Jan 2099 00:00:00 +0000']) {
      const r = await read(`${headers([`Date: ${date}`])}\r\n\r\n5 ea ${BOLT} ${date}\r\n`);
      expect(r.received_at.toISOString().slice(0, 10)).toBe(today);
    }
  });

  it('reads an email that is attached to an email, and the file in it', async () => {
    const inner = [
      'From: Sam <sam@inner.test>', 'Subject: Need these', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="i"', '',
      '--i', 'Content-Type: text/plain', '', `Please quote\r\n7 ea ${NUT}`,
      '--i', 'Content-Type: text/csv; name="list.csv"', 'Content-Disposition: attachment; filename="list.csv"', '', `Qty,UOM,Part\n5,EA,${BOLT}`, '--i--',
    ];
    const r = await read(withFile(['Content-Type: message/rfc822; name="Need these.eml"', 'Content-Disposition: attachment; filename="Need these.eml"', '', ...inner]));
    expect(items(r).sort()).toEqual([`5 ${BOLT}`, `7 ${NUT}`]);
    expect(r.codes).not.toContain('FILE_NOT_READ');
    expect(r.message.body_text).toContain('sam@inner.test');
  });

  it('drafts a list of 5,000 lines, and takes a change to it without a long wait', async () => {
    const rows = Array.from({ length: 5000 }, (_, i) => `${i + 1},EA,${i % 2 ? BOLT : NUT}`);
    const r = await read(withFile(['Content-Type: text/csv; name="a.csv"', 'Content-Disposition: attachment; filename="a.csv"', '', `Qty,UOM,Part\n${rows.join('\n')}`]), 45_000);
    const { lines, row_version } = r.quote.version;
    expect(lines).toHaveLength(5000);
    expect(Number(lines[4999].extended_price)).toBe(5000 * 1.25);
    const started = Date.now();
    const edited = await s.api('patch', `/v1/quotes/${r.quote.quotation.id}/lines/${lines[0].id}`, { rowVersion: row_version, qty: '9' }).expect(200);
    expect(Date.now() - started).toBeLessThan(6_000);
    expect(Number(edited.body.version.total) - Number(r.quote.version.total)).toBeCloseTo(8 * 0.4, 2);
  }, 70_000);

  it('asks about a quantity that cannot be one, and reads the rest', async () => {
    const r = await read(`${headers()}\r\n\r\nPlease quote\r\n99999999999999999999 ea ${BOLT}\r\n5 ea ${NUT}\r\n`);
    expect(r.lines.map((l) => l.qty === null)).toEqual([true, false]);
    expect(r.codes).toContain('MISSING_QTY');
  });

  it('does not make 1250 of 12,50', async () => {
    const r = await read(withFile(['Content-Type: text/csv; name="a.csv"', 'Content-Disposition: attachment; filename="a.csv"', '', `Qty;UOM;Part\n12,50;EA;${BOLT}\n1,200;EA;${NUT}`]));
    expect(r.lines.map((l) => (l.qty === null ? null : Number(l.qty)))).toEqual([null, 1200]);
  });

  it('points at a part of a piece', async () => {
    const r = await read(withFile(['Content-Type: text/csv; name="a.csv"', 'Content-Disposition: attachment; filename="a.csv"', '', `Qty,UOM,Part\n1.2,EA,${BOLT}`]));
    expect(r.quote.version.exceptions).toContainEqual(expect.objectContaining({ code: 'QTY_ANOMALY', message: '1.2 EA is not a whole number' }));
  });

  it('drafts a quote for more money than there is', async () => {
    await s.importCatalog(`${CATALOG}\nI9,WB-7123-99-304,WIDGET WITH A BARCODE AS ITS PRICE,EA,712345678904,1`);
    const r = await read(`${headers()}\r\n\r\nPlease quote\r\n90000 ea WB-7123-99-304\r\n`);
    expect(Number(r.quote.version.total)).toBe(712345678904 * 90000);
  });
});

describe('the same thing twice', () => {
  it('does not add an address that is there already', async () => {
    await s.api('post', '/v1/mailboxes', { displayAddress: 'sales@acme.test' }).expect(201);
    await s.api('post', '/v1/mailboxes', { displayAddress: 'Sales@Acme.test' }).expect(409);
  });
});

describe('a quote pushed to its limits', () => {
  const draft = async () => {
    const r = await read(`${headers()}\r\n\r\nPlease quote ${crypto.randomUUID()}\r\n5 ea ${BOLT}\r\n`);
    return { ...r, url: `/v1/quotes/${r.quote.quotation.id}`, line: r.quote.version.lines[0].id as string };
  };
  const now = async (url: string) => (await s.api('get', url).expect(200)).body;
  const post = async (url: string, action: string, body: object = {}) => s.api('post', `${url}/${action}`, { rowVersion: (await now(url)).version.row_version, ...body });
  const sent = async () => {
    const d = await draft();
    const customerId = (await s.api('post', '/v1/customers', { erpCustomerId: crypto.randomUUID().slice(0, 8), name: 'Edge Works' }).expect(201)).body.id;
    await s.api('patch', `${d.url}/header`, { rowVersion: (await now(d.url)).version.row_version, customerId, shipTo: '1 Main St' }).expect(200);
    expect((await post(d.url, 'submit')).body.error).toBeUndefined();
    await s.api('post', `${d.url}/mark-sent`).expect(201);
    return { ...d, customerId };
  };

  it('refuses a number it could not keep as typed', async () => {
    const d = await draft();
    const edit = async (body: object) => s.api('patch', `${d.url}/lines/${d.line}`, { rowVersion: (await now(d.url)).version.row_version, ...body });
    expect((await edit({ qty: '0.00001' })).body.error.message).toBe('Quantity: 4 decimals at most');
    expect((await edit({ unitPrice: '0.0000001' })).body.error.message).toBe('Unit price: 6 decimals at most');
    expect((await edit({ qty: '1000000000' })).body.error.message).toBe('Quantity: must be less than 1,000,000,000');
    expect((await edit({ note: 'x'.repeat(50000) })).status).toBe(400);
    const { version } = await now(d.url);
    expect(Number(version.lines[0].qty)).toBe(5);
  });

  it('refuses a customer or an item that is not in this company', async () => {
    const d = await draft();
    const nobody = crypto.randomUUID();
    await s.api('patch', `${d.url}/header`, { rowVersion: (await now(d.url)).version.row_version, customerId: nobody }).expect(404);
    const rule = { ruleType: 'PCT_OFF_LIST', rulePayload: { pct: '5' } };
    await s.api('post', '/v1/price-rules', { ...rule, customerId: nobody }).expect(404);
    await s.api('post', '/v1/price-rules', { ...rule, catalogItemId: nobody }).expect(404);
    await s.api('post', `/v1/rfqs/upload/${crypto.randomUUID()}/complete`, { bodyText: '5 ea bolt', customerId: nobody, files: [] }).expect(404);
    const { version } = await now(d.url);
    expect(version.header.customerErpId ?? null).toBeNull();
  });

  it('does not send a quote with nothing on it', async () => {
    const d = await draft();
    await s.api('delete', `${d.url}/lines/${d.line}`, { rowVersion: (await now(d.url)).version.row_version }).expect(200);
    const res = await post(d.url, 'submit');
    expect(res.status).toBe(400);
    expect(res.body.error.message).toBe('There is nothing on this quote yet. Add a line first.');
  });

  it('opens a lost quote again when it is quoted anew', async () => {
    const d = await sent();
    await s.api('post', `${d.url}/outcome`, { outcome: 'lost', reason: 'price' }).expect(201);
    await s.api('post', `${d.url}/new-version`).expect(201);
    expect((await now(d.url)).quotation.outcome).toBeNull();
  });

  it('takes one acceptance when the buyer clicks five times', async () => {
    const d = await sent();
    const link = (await s.api('post', `${d.url}/buyer-link`).expect(201)).body;
    const { token } = link;
    const click = () => request(s.app.getHttpServer()).post(`/v1/buyer-links/${token}/respond`).send({ action: 'accept', buyerName: 'Jo', poNumber: 'PO-1' });
    const answers = await Promise.all([1, 2, 3, 4, 5].map(click));
    expect(answers.filter((a) => a.status >= 500)).toHaveLength(0);
    const [responses, orders] = await inTenant(TENANT, (tx) =>
      Promise.all([tx.buyerResponse.count({ where: { quotation_id: d.quote.quotation.id } }), tx.inboundOrder.count({ where: { quote_id: d.quote.quotation.id } })]),
    );
    expect([responses, orders]).toEqual([1, 1]);
  });
});

describe('catalog files nobody planned for', () => {
  const load = async (csvText: string, mode: 'full' | 'delta' = 'delta') => {
    const imp = (await s.api('post', '/v1/catalog/imports', { csvText, mode }).expect(201)).body;
    return s.api('post', `/v1/catalog/imports/${imp.importId}/confirm-mapping`, { mapping: imp.proposedMapping });
  };
  const item = (sku: string) => inTenant(TENANT, (tx) => tx.catalogItem.findFirst({ where: { sku } }));

  it('leaves out the rows it cannot read, and keeps the rest', async () => {
    const res = await load(
      ['sku,name,uom,list_price', 'CF-1,PIPE 1/2" X 10,FT,1', 'CF-2,NUT 1/2",EA,"12,50"', 'CF-3,NUT,EA,99999999999999999999', 'CF-4,NUT,EA,-5', 'CF-5,NUT 3/4",EA,"1,250.50"'].join('\n'),
    );
    expect(res.body).toMatchObject({ validRows: 2, rejectedRows: 3 });
    expect((await item('CF-1'))?.name).toBe('PIPE 1/2" X 10');
    expect(Number((await item('CF-5'))?.list_price)).toBe(1250.5);
  });

  it('keeps the link to the ERP, and follows an item that got another number', async () => {
    expect((await load('erp_item_id,sku,name\nE-7,CF-OLD,NUT\nE-8,CF-8,PIN')).status).toBe(201);
    const before = await item('CF-OLD');
    // A price file knows nothing of the numbers inside the ERP.
    await load('sku,name,list_price\nCF-8,PIN,2').then((r) => expect(r.status).toBe(201));
    expect(await item('CF-8')).toMatchObject({ erp_item_id: 'E-8' });
    expect((await load('erp_item_id,sku,name\nE-7,CF-NEW,NUT')).status).toBe(201);
    expect((await item('CF-NEW'))?.id).toBe(before?.id);
    // The two numbers changed places, and one stands in the file twice.
    const res = await load('erp_item_id,sku,name\nE-8,CF-NEW,NUT\nE-7,CF-8,PIN\nE-7,CF-9,CLIP');
    expect(res.body).toMatchObject({ validRows: 2, rejectedRows: 1 });
    expect([(await item('CF-NEW'))?.erp_item_id, (await item('CF-8'))?.erp_item_id]).toEqual(['E-8', 'E-7']);
  });

  it('does not switch an item off because its price could not be read', async () => {
    expect((await load(`${CATALOG}\nI5,CF-20,PIN,EA,3,1`, 'full')).status).toBe(201);
    expect((await load(`${CATALOG}\nI5,CF-20,PIN,EA,call us,1`, 'full')).status).toBe(201);
    expect((await item('CF-20'))?.is_active).toBe(true);
    expect((await item('CF-1'))?.is_active).toBe(false);
  });
});

describe('Redis does not answer', () => {
  it('is not said of a worker that only waits for a job planned for later', async () => {
    const said: string[] = [];
    const { worker } = s.get<MaintenanceProcessor>(MaintenanceProcessor);
    worker.on('error', (err) => said.push(err.message));
    await new Promise((r) => setTimeout(r, REDIS_ANSWER_MS + 6_000));
    expect(said).toEqual([]);
  }, 20_000);

  it('says so instead of waiting, and loses nothing', async () => {
    const upload = `/v1/rfqs/upload/${crypto.randomUUID()}/complete`;
    const body = { subject: 'Counter request', bodyText: `Please quote\n5 ea ${BOLT}`, files: [] };
    await s.withoutRedis(async () => {
      const started = Date.now();
      const [health, saved, list] = await Promise.all([s.api('get', '/v1/health'), s.api('post', upload, body), s.api('get', '/v1/rfqs')]);
      expect([health.status, saved.status, list.status]).toEqual([503, 503, 200]);
      expect(Date.now() - started).toBeLessThan(15_000);
    });
    // Pressing the button again finishes it, and does not make a second request.
    const again = (await s.api('post', upload, body).expect(201)).body;
    for (let i = 0; i < 50; i++) {
      if ((await inTenant(TENANT, (tx) => tx.rfq.count({ where: { message_id: again.messageId, stage: 'notify.draft' } }))) > 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(await inTenant(TENANT, (tx) => tx.rfq.count({ where: { message_id: again.messageId, stage: 'notify.draft' } }))).toBe(1);
  }, 60_000);
});
