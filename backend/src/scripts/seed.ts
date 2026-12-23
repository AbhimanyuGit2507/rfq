import 'dotenv/config';
import fs from 'node:fs';
import argon2 from 'argon2';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import pg from 'pg';
import { loadDefaultPack } from '@cd/vertical-packs';
import { normId } from '../modules/catalog/normalise.js';
import { EmbeddingService, formatPgVector } from '../modules/catalog/embedding.service.js';

if (fs.existsSync('.env') && typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile('.env');
  } catch {
    // ignore
  }
}

async function main() {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL required');

  const pool = new pg.Pool({ connectionString: dbUrl });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  await prisma.$connect();

  const tenantId = '10000000-0000-4000-8000-000000000001';
  const adminId = '20000000-0000-4000-8000-000000000001';
  const repId = '20000000-0000-4000-8000-000000000002';
  const managerId = '20000000-0000-4000-8000-000000000003';
  const mailboxId = '30000000-0000-4000-8000-000000000001';

  const existing = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM platform.tenants WHERE id = ${tenantId}::uuid
  `;

  if (existing.length === 0) {
    await prisma.$executeRaw`
      SELECT platform.create_tenant(${tenantId}::uuid, 'acme-fasteners', 'Acme Fasteners & Supply', 'pilot', 'pilot', 'us')
    `;
  }

  const pwHash = await argon2.hash('Counterdesk123!', { type: argon2.argon2id });
  const pack = loadDefaultPack('fasteners');
  const embSvc = new EmbeddingService();

  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;

    await tx.tenantSettings.upsert({
      where: { tenant_id: tenantId },
      create: {
        tenant_id: tenantId,
        vertical_pack: 'fasteners',
        branding: {
          companyName: 'Acme Fasteners & Supply',
          address: '400 Industrial Pkwy, Columbus, OH 43215',
          primaryColor: '#0f172a',
          accentColor: '#2563eb',
          termsText: 'Net 30. Prices valid 30 days. F.O.B. Shipping Point.',
        },
        rep_view_all: true,
      },
      update: {},
    });

    for (const u of [
      { id: adminId, name: 'Alex Admin', email: 'admin@acme.test', role: 'admin' },
      { id: repId, name: 'Riley Rep', email: 'rep@acme.test', role: 'rep' },
      { id: managerId, name: 'Morgan Manager', email: 'manager@acme.test', role: 'manager' },
    ]) {
      await tx.user.upsert({
        where: { tenant_id_email: { tenant_id: tenantId, email: u.email } },
        create: { id: u.id, tenant_id: tenantId, name: u.name, email: u.email, role: u.role },
        update: {},
      });
    }

    await tx.mailbox.upsert({
      where: { id: mailboxId },
      create: {
        id: mailboxId,
        tenant_id: tenantId,
        kind: 'redirect',
        display_address: 'quotes@acmefasteners.test',
        intake_address: 'acme-fasteners-7f3k2a@in.counterdesk.local',
      },
      update: {},
    });

    const cust = await tx.customer.upsert({
      where: { tenant_id_erp_customer_id: { tenant_id: tenantId, erp_customer_id: 'C-10233' } },
      create: {
        tenant_id: tenantId,
        erp_customer_id: 'C-10233',
        name: 'BuyerCo Manufacturing',
        email_domains: ['buyerco.test'],
        terms: 'Net 30',
        credit_limit_cache: '50000.00',
        open_balance_cache: '12000.00',
      },
      update: {},
    });

    const existingContact = await tx.customerContact.findFirst({
      where: { email_norm: 'jsmith@buyerco.test' },
    });
    if (!existingContact) {
      await tx.customerContact.create({
        data: {
          tenant_id: tenantId,
          customer_id: cust.id,
          name: 'John Smith',
          email_norm: 'jsmith@buyerco.test',
        },
      });
    }

    const sampleItems = [
      {
        sku: 'HB-050-13-200-304',
        mpn: 'ASME-HB-050-200-304',
        name: 'Hex Bolt 1/2"-13 x 2" 304 Stainless Steel',
        cat: 'fasteners',
        base: 'EA',
        convs: [
          { uom: 'EA', factor: '1', sellable: false },
          { uom: 'BX', factor: '12', sellable: true },
          { uom: 'CS', factor: '144', sellable: true },
        ],
        list: '1.666667',
        cost: '0.950000',
        qty: '240',
      },
      {
        sku: 'HB-050-13-200-316',
        mpn: 'ASME-HB-050-200-316',
        name: 'Hex Bolt 1/2"-13 x 2" 316 Stainless Steel',
        cat: 'fasteners',
        base: 'EA',
        convs: [
          { uom: 'EA', factor: '1', sellable: false },
          { uom: 'BX', factor: '12', sellable: true },
        ],
        list: '2.250000',
        cost: '1.300000',
        qty: '120',
      },
      {
        sku: 'SHCS-M12-175-50-316',
        mpn: 'DIN912-M12-50-A4',
        name: 'Socket Head Cap Screw M12x1.75x50 316 Stainless',
        cat: 'fasteners',
        base: 'EA',
        convs: [{ uom: 'EA', factor: '1', sellable: true }],
        list: '1.850000',
        cost: '1.100000',
        qty: '500',
      },
      {
        sku: 'FW-050-304',
        mpn: 'USS-FW-050-304',
        name: 'Flat Washer 1/2" 304 Stainless Steel',
        cat: 'fasteners',
        base: 'EA',
        convs: [
          { uom: 'EA', factor: '1', sellable: false },
          { uom: 'C', factor: '100', sellable: true },
        ],
        list: '0.120000',
        cost: '0.060000',
        qty: '2000',
      },
    ];

    for (const s of sampleItems) {
      const specs = pack.extract(s.name);
      const item = await tx.catalogItem.upsert({
        where: { tenant_id_sku: { tenant_id: tenantId, sku: s.sku } },
        create: {
          tenant_id: tenantId,
          erp_item_id: s.sku,
          sku: s.sku,
          sku_norm: normId(s.sku),
          mpn: s.mpn,
          mpn_norm: normId(s.mpn),
          name: s.name,
          description: s.name,
          category_code: s.cat,
          specs: specs as object,
          base_uom: s.base,
          uom_conversions: s.convs as object,
          list_price: s.list,
          standard_cost: s.cost,
          qty_available_cache: s.qty,
        },
        update: {},
      });
      const vec = embSvc.hashEmbed(`${s.sku} | ${s.mpn} | ${s.name}`);
      await tx.$executeRaw`
        UPDATE public.catalog_items SET embedding = ${formatPgVector(vec)}::vector WHERE id = ${item.id}::uuid
      `;
    }
  });

  // Register platform identities & intake route idempotently
  for (const [id, email] of [
    [adminId, 'admin@acme.test'],
    [repId, 'rep@acme.test'],
    [managerId, 'manager@acme.test'],
  ] as const) {
    const found = await prisma.$queryRaw<Array<{ user_id: string }>>`
      SELECT user_id FROM platform.lookup_login(${email})
    `;
    if (found.length === 0) {
      await prisma.$executeRaw`
        SELECT platform.create_identity(${id}::uuid, ${tenantId}::uuid, ${email}, ${pwHash})
      `;
    }
  }
  await prisma.$executeRaw`
    SELECT platform.register_intake_route('acme-fasteners-7f3k2a@in.counterdesk.local', ${tenantId}::uuid, ${mailboxId}::uuid, true)
  `;

  console.log('Seeded demo tenant acme-fasteners (admin@acme.test / rep@acme.test / manager@acme.test, pw: Counterdesk123!)');
  await prisma.$disconnect();
  await pool.end();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

