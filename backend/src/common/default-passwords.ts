import pg from 'pg';

/** Written in this repository for local development, so everyone knows them. */
const DEV_ROLES = [
  ['cd_app', 'cd_app_dev_password'],
  ['cd_migrator', 'cd_migrator_dev_password'],
] as const;

/**
 * Migration 2 creates these roles with the development passwords when they do not exist yet. The app
 * may use another login and never notice, so this tries the doors themselves.
 */
export async function rolesWithDefaultPassword(databaseUrl: string): Promise<string[]> {
  const open: string[] = [];
  for (const [role, password] of DEV_ROLES) {
    const url = new URL(databaseUrl);
    url.username = role;
    url.password = password;
    const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 5_000 });
    client.on('error', () => undefined);
    try {
      await client.connect();
      open.push(role);
    } catch {
      // Refused, as it should be.
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  return open;
}

export async function refuseDefaultPasswords(databaseUrl: string): Promise<void> {
  const open = await rolesWithDefaultPassword(databaseUrl);
  if (open.length > 0) {
    throw new Error(
      `The database accepts the development password for ${open.join(' and ')}. Set your own with scripts/create-db-roles.mjs, then start again.`,
    );
  }
}
