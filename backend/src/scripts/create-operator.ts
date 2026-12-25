import 'reflect-metadata';
import { parseArgs } from 'node:util';
import { NestFactory } from '@nestjs/core';

const USAGE = `Lets somebody into the super admin panel at /super-admin, or takes that away.

  node dist/scripts/create-operator.js --email you@your-domain.com --name "Your name"
  node dist/scripts/create-operator.js --email you@your-domain.com --block

  Run it again for the same email to get a new password and new codes.`;

const { values } = parseArgs({ options: { email: { type: 'string' }, name: { type: 'string' }, block: { type: 'boolean' } } });
const email = values.email?.trim().toLowerCase() ?? '';
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || (!values.block && !values.name?.trim())) {
  console.error(USAGE);
  process.exit(2);
}

// Without this the script would start taking jobs from the queue.
process.env.MODE = 'api';
const { AppModule } = await import('../app.module.js');
const { PlatformService } = await import('../modules/platform/platform.service.js');
const { saveOperator } = await import('../modules/operator/save-operator.js');
const app = await NestFactory.createApplicationContext(AppModule, { logger: ['error'] });
try {
  const platform = app.get(PlatformService);
  if (values.block) {
    console.log((await platform.blockOperator(email)) ? `${email} can no longer sign in` : `${email} could not sign in anyway`);
  } else {
    const made = await saveOperator(platform, { email, name: values.name!.trim() });
    console.log(`${email} can sign in at ${(process.env.WEB_BASE_URL ?? '').replace(/\/$/, '')}/super-admin\n`);
    console.log(`Password:          ${made.password}`);
    console.log(`Authenticator key: ${made.secret}\n`);
    console.log('Add the key to an authenticator app (Google Authenticator, 1Password and others) and keep the password in a password manager. Neither is shown again.');
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await app.close();
}
