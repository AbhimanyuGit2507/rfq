import { PACK_IDS } from '@cd/vertical-packs';
import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { NestFactory } from '@nestjs/core';
import { PLAN_IDS } from '@cd/contracts';

const USAGE = `Creates a workspace for a new customer.

  node dist/scripts/create-workspace.js --name "Bolt Barn" --admin-name "Lee" --admin-email lee@boltbarn.com --buyer-address quotes@boltbarn.com

  --plan       pilot (default), lite, starter, growth or scale
  --pack       general (default, any products), or extra rules: fasteners, pvf or electrical
  --timezone   for example America/Chicago`;

const { values } = parseArgs({
  options: {
    name: { type: 'string' },
    'admin-name': { type: 'string' },
    'admin-email': { type: 'string' },
    'buyer-address': { type: 'string' },
    plan: { type: 'string' },
    pack: { type: 'string' },
    timezone: { type: 'string' },
  },
});
const { name, pack, timezone } = values;
const plan = PLAN_IDS.find((p) => p === (values.plan ?? 'pilot'));
const [adminName, adminEmail, buyerAddress] = [values['admin-name'], values['admin-email'], values['buyer-address']];
const isEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
if (!plan || !name || !adminName || !adminEmail || !isEmail(adminEmail) || (buyerAddress && !isEmail(buyerAddress)) || (pack && !(PACK_IDS as readonly string[]).includes(pack))) {
  console.error(USAGE);
  process.exit(2);
}

// Without this the script would start taking jobs from the queue.
process.env.MODE = 'api';
const { AppModule } = await import('../app.module.js');
const { provisionWorkspace } = await import('../modules/workspace/provision.js');
const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
try {
  const made = await provisionWorkspace(app, { name, adminName, adminEmail, buyerAddress, pack, timezone, plan });
  console.log(`Created ${name} (${made.slug}, ${made.tenantId})`);
  if (made.intakeAddress) console.log(`Redirect ${buyerAddress} to ${made.intakeAddress}`);
  console.log(made.emailed ? `An invitation went to ${adminEmail}` : `Send this link to ${adminEmail}, it works once until ${made.linkExpiresAt.toUTCString()}:\n${made.passwordLink}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await app.close();
}
