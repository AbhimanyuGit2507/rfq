import net from 'node:net';
import pg from 'pg';
import { logJson } from './logger.js';

/**
 * Row security keeps customers apart, and PostgreSQL skips it without a word for a superuser and for a
 * login with BYPASSRLS. A login that owns the tables could switch it off.
 */
export async function refuseUnsafeLogin(databaseUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 10_000 });
  await client.connect();
  try {
    const { rows } = await client.query<{ name: string; unsafe: boolean; encrypted: boolean }>(`
      SELECT current_user AS name,
        r.rolsuper OR r.rolbypassrls OR coalesce((SELECT pg_has_role(current_user, o.oid, 'member') FROM pg_roles o WHERE o.rolname = 'cd_platform_owner'), false) AS unsafe,
        coalesce((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS encrypted
      FROM pg_roles r WHERE r.rolname = current_user`);
    if (rows[0]?.unsafe) {
      throw new Error(
        `DATABASE_URL signs in as ${rows[0].name}, which can read past the walls between customers. Use cd_app, which scripts/create-db-roles.mjs makes.`,
      );
    }
    if (!rows[0]?.encrypted && !isPrivateHost(new URL(databaseUrl).hostname)) {
      logJson('warn', 'The connection to the database is not encrypted. Add ?sslmode=verify-full to DATABASE_URL, see docs/runbooks/going-live.md');
    }
  } finally {
    await client.end();
  }
}

/** A name without a dot is another container, and these ranges are never on the internet. */
export function isPrivateHost(host: string): boolean {
  if (net.isIP(host)) return /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host);
  return !host.includes('.') || host.endsWith('.internal') || host.endsWith('.local');
}
