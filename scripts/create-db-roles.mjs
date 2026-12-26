/**
 * Creates the database roles with your own passwords, or sets new passwords on roles that exist.
 * Run it before the first migration and again whenever the passwords change:
 *
 *   ADMIN_DATABASE_URL=postgresql://admin:...@host:5432/db \
 *   CD_APP_PASSWORD=... CD_MIGRATOR_PASSWORD=... CD_BACKUP_PASSWORD=... node scripts/create-db-roles.mjs
 */
import pg from 'pg';

export async function createDbRoles({ adminUrl, appPassword, migratorPassword, backupPassword }) {
  const given = { appPassword, migratorPassword, ...(backupPassword ? { backupPassword } : {}) };
  for (const [name, value] of Object.entries(given)) {
    if (!value || value.length < 16 || value.endsWith('_dev_password')) {
      throw new Error(`${name} has to be a password of your own with at least 16 characters`);
    }
  }
  if (new Set(Object.values(given)).size !== Object.keys(given).length) throw new Error('The passwords have to differ');

  const db = new pg.Client({ connectionString: adminUrl });
  await db.connect();
  try {
    await db.query('BEGIN');
    const roles = [
      ['cd_platform_owner', 'NOLOGIN', null],
      ['cd_readonly_support', 'NOLOGIN NOCREATEDB NOCREATEROLE', null],
      // Reads every workspace for the backup and can change nothing. Without a password it cannot sign in.
      ['cd_backup', `${backupPassword ? 'LOGIN' : 'NOLOGIN'} NOCREATEDB NOCREATEROLE`, backupPassword],
      ['cd_migrator', 'LOGIN', migratorPassword],
      ['cd_app', 'LOGIN NOCREATEDB NOCREATEROLE', appPassword],
    ];
    for (const [role, options, password] of roles) {
      const { rowCount } = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      const withPassword = password ? ` PASSWORD ${pg.escapeLiteral(password)}` : '';
      await db.query(`${rowCount ? 'ALTER' : 'CREATE'} ROLE ${role} WITH ${options}${withPassword}`);
    }
    const { rows } = await db.query('SELECT current_database() AS name');
    await db.query(`GRANT CREATE ON DATABASE ${pg.escapeIdentifier(rows[0].name)} TO cd_migrator`);
    await db.query('GRANT USAGE, CREATE ON SCHEMA public TO cd_migrator');
    await db.query('GRANT cd_platform_owner TO cd_migrator');
    // Extensions can need more rights than the migration role has.
    for (const ext of ['pgcrypto', 'pg_trgm', 'vector', 'btree_gin']) {
      await db.query(`CREATE EXTENSION IF NOT EXISTS ${ext}`);
    }
    await db.query('COMMIT');
  } catch (err) {
    await db.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    await db.end();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const { ADMIN_DATABASE_URL, CD_APP_PASSWORD, CD_MIGRATOR_PASSWORD, CD_BACKUP_PASSWORD } = process.env;
  if (!ADMIN_DATABASE_URL) {
    console.error('Set ADMIN_DATABASE_URL, CD_APP_PASSWORD and CD_MIGRATOR_PASSWORD.');
    process.exit(1);
  }
  await createDbRoles({
    adminUrl: ADMIN_DATABASE_URL,
    appPassword: CD_APP_PASSWORD,
    migratorPassword: CD_MIGRATOR_PASSWORD,
    backupPassword: CD_BACKUP_PASSWORD,
  });
  console.log('Database roles are ready.');
}
