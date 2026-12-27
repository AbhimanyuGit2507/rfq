import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDbRoles } from '../../scripts/create-db-roles.mjs';
import { repoRoot } from './harness.js';

/** Hosting providers hand out an admin who is not a superuser and cannot pass row security. */
const HOST_ADMIN = 'postgresql://host_admin:host-admin-password@localhost:5432';
const PASSWORDS = { appPassword: 'backup-test-app-password', migratorPassword: 'backup-test-migrator-password', backupPassword: 'backup-test-backup-password' };
let db: StartedTestContainer;
const outside = (user: string, password: string, name: string) => `postgresql://${user}:${password}@${db.getHost()}:${db.getMappedPort(5432)}/${name}`;
const run = (env: Record<string, string>, script: string, ...args: string[]) => db.exec(['sh', `/scripts/${script}`, ...args], { env });

async function query(url: string, sql: string, values: unknown[] = []) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return (await client.query(sql, values)).rows;
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  db = await new GenericContainer('pgvector/pgvector:pg16')
    .withEnvironment({ POSTGRES_USER: 'postgres', POSTGRES_PASSWORD: 'pg', POSTGRES_DB: 'postgres' })
    .withCopyFilesToContainer(['backup-db.sh', 'restore-db.sh'].map((f) => ({ source: path.join(repoRoot, 'scripts', f), target: `/scripts/${f}` })))
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start();
  const root = outside('postgres', 'pg', 'postgres');
  await query(root, `CREATE ROLE host_admin LOGIN CREATEROLE CREATEDB PASSWORD 'host-admin-password'`);
  for (const name of ['cd', 'empty_one']) {
    await query(root, `CREATE DATABASE ${name} OWNER host_admin`);
    // Extensions are what the provider allows its admin to add.
    await query(outside('postgres', 'pg', name), 'CREATE EXTENSION vector');
  }
  await createDbRoles({ adminUrl: outside('host_admin', 'host-admin-password', 'cd'), ...PASSWORDS });

  const migrator = new pg.Client({ connectionString: outside('cd_migrator', PASSWORDS.migratorPassword, 'cd') });
  await migrator.connect();
  const migrations = path.join(repoRoot, 'prisma', 'migrations');
  for (const dir of fs.readdirSync(migrations).sort()) {
    const file = path.join(migrations, dir, 'migration.sql');
    if (fs.existsSync(file)) await migrator.query(fs.readFileSync(file, 'utf8'));
  }
  await migrator.end();

  const app = outside('cd_app', PASSWORDS.appPassword, 'cd');
  for (const name of ['One', 'Two']) {
    const id = crypto.randomUUID();
    await query(app, `SELECT platform.create_tenant($1::uuid, $2, $3, 'pilot', 'pilot', 'us')`, [id, name.toLowerCase(), name]);
    const client = new pg.Client({ connectionString: app });
    await client.connect();
    await client.query(`SELECT set_config('app.tenant_id', $1, false)`, [id]);
    await client.query(`INSERT INTO customers (id, tenant_id, erp_customer_id, name) VALUES (gen_random_uuid(), $1, 'C1', $2)`, [id, `Customer of ${name}`]);
    await client.end();
  }
}, 180_000);
afterAll(() => db?.stop());

const backupUrl = `postgresql://cd_backup:${PASSWORDS.backupPassword}@localhost:5432/cd`;
let file = '';

it('saves every workspace with a login that is not a superuser', async () => {
  const done = await run({ BACKUP_DATABASE_URL: backupUrl }, 'backup-db.sh', '/backups');
  expect(done.output).toMatch(/Saved \/backups\/counterdesk-/);
  expect(done.exitCode).toBe(0);
  file = /Saved (\S+)/.exec(done.output)![1]!;
});

it('brings everything back into an empty database, with an admin who is not a superuser', async () => {
  const done = await run({ RESTORE_DATABASE_URL: `${HOST_ADMIN}/empty_one` }, 'restore-db.sh', file);
  expect(done.output).not.toMatch(/error/i);
  expect(done.exitCode).toBe(0);
  const names = await query(outside('postgres', 'pg', 'empty_one'), 'SELECT name FROM customers ORDER BY name');
  expect(names.map((r) => r.name)).toEqual(['Customer of One', 'Customer of Two']);
  // The customers stay apart in the restored copy as well.
  expect(await query(outside('cd_app', PASSWORDS.appPassword, 'empty_one'), 'SELECT name FROM customers')).toEqual([]);
  const again = await run({ RESTORE_DATABASE_URL: `${HOST_ADMIN}/empty_one` }, 'restore-db.sh', file);
  expect(again.exitCode).not.toBe(0);
  expect(again.output).toMatch(/not empty/);
});

it('refuses a login that would save only part of the data', async () => {
  const app = await run({ BACKUP_DATABASE_URL: `postgresql://cd_app:${PASSWORDS.appPassword}@localhost:5432/cd` }, 'backup-db.sh', '/other');
  expect(app.exitCode).not.toBe(0);
  expect(app.output).toMatch(/cd_backup/);

  // A new table somebody forgot to open for the backup.
  const root = outside('postgres', 'pg', 'cd');
  await query(root, 'CREATE TABLE forgotten (tenant_id uuid); ALTER TABLE forgotten ENABLE ROW LEVEL SECURITY; GRANT SELECT ON forgotten TO cd_backup');
  const partial = await run({ BACKUP_DATABASE_URL: backupUrl }, 'backup-db.sh', '/other');
  expect(partial.exitCode).not.toBe(0);
  expect(partial.output).toMatch(/forgotten/);
});

it('lets the backup login read and nothing else', async () => {
  await expect(query(outside('cd_backup', PASSWORDS.backupPassword, 'cd'), 'DELETE FROM customers')).rejects.toThrow(/permission denied/);
});
