/**
 * Tries everything the settings point to, one line each. "sh scripts/server.sh check" runs it in the backend image.
 * It leaves nothing behind but a deleted test file, and never prints a secret.
 */
import crypto from 'node:crypto';
import { DeleteObjectCommand, GetBucketVersioningCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { Redis } from 'ioredis';
import nodemailer from 'nodemailer';
import pg from 'pg';
import { EnvSchema } from '../backend/dist/common/config.js';
import { refuseUnsafeLogin } from '../backend/dist/common/database-login.js';

const env = process.env;
const WAIT = 10_000;
const good = (text) => console.log(`good  ${text}`);
const look = (text) => console.log(`look  ${text}`);
const fix = (text) => {
  console.log(`fix   ${text}`);
  process.exitCode = 1;
};
const reason = (err) => String(err?.message || err?.code || err?.name || err).split('\n')[0];

function settings() {
  // The compose file sets this one.
  const parsed = EnvSchema.safeParse({ SIDECAR_URL: 'http://sidecar:8001', ...env });
  const problems = parsed.success ? [] : parsed.error.issues.map((i) => [i.path.join('.'), i.message]);
  if (!env.DATABASE_MIGRATE_URL) problems.push(['DATABASE_MIGRATE_URL', '']);
  for (const [name, message] of problems) fix(`Settings: ${name} ${env[name] ? message : 'is empty. Run "sh scripts/server.sh init"'}`);
  if (!problems.length) good('Settings: everything that is needed is there');
}

async function query(url, sql) {
  const db = new pg.Client({ connectionString: url, connectionTimeoutMillis: WAIT });
  await db.connect();
  try {
    return (await db.query(sql)).rows;
  } finally {
    await db.end();
  }
}

async function database() {
  const { ADMIN_DATABASE_URL, DATABASE_URL, DATABASE_MIGRATE_URL, CD_BACKUP_PASSWORD } = env;
  let working;
  if (ADMIN_DATABASE_URL) {
    try {
      await query(ADMIN_DATABASE_URL, 'SELECT 1');
      working = ADMIN_DATABASE_URL;
      good('Database: the admin login works. After the first start, empty ADMIN_DATABASE_URL and the three CD_ passwords');
    } catch (err) {
      fix(`Database: the admin login does not work (${reason(err)}). Check ADMIN_DATABASE_URL and whether the provider lets this server in`);
    }
  }
  const logins = [['cd_app', 'DATABASE_URL', DATABASE_URL]];
  if (URL.canParse(DATABASE_MIGRATE_URL)) {
    // Prisma has words of its own for a checked certificate, which this library would read as something else.
    const url = new URL(DATABASE_MIGRATE_URL);
    if (url.searchParams.get('sslaccept') === 'strict') url.search = '?sslmode=verify-full';
    logins.push(['cd_migrator', 'DATABASE_MIGRATE_URL', String(url)]);
  }
  if (CD_BACKUP_PASSWORD && URL.canParse(DATABASE_URL)) {
    const url = new URL(DATABASE_URL);
    url.username = 'cd_backup';
    url.password = CD_BACKUP_PASSWORD;
    logins.push(['cd_backup', 'CD_BACKUP_PASSWORD', String(url)]);
  }
  for (const [login, name, url] of logins) {
    if (!url) continue;
    try {
      await (login === 'cd_app' ? refuseUnsafeLogin(url) : query(url, 'SELECT 1'));
      working ??= url;
      good(`Database: ${login} can sign in`);
    } catch (err) {
      // Class 28 is a refused sign-in. The release step gives the logins their passwords while the admin login is there.
      if (working === ADMIN_DATABASE_URL && /^28/.test(err?.code)) good(`Database: ${login} gets its password at the next start`);
      else fix(`Database: ${login} does not work (${reason(err)}). Check ${name}`);
    }
  }
  if (!working) return;
  const [row] = await query(
    working,
    `SELECT current_setting('server_version_num')::int AS version, EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') AS vector`,
  );
  if (row.version < 160000) fix('Database: this is an older PostgreSQL. Counterdesk needs 16');
  if (row.vector) good('Database: pgvector is there');
  else fix('Database: pgvector is missing. Ask the provider for it, or take one that has it');
}

async function redis() {
  if (!env.REDIS_URL) return;
  const client = new Redis(env.REDIS_URL, { lazyConnect: true, connectTimeout: WAIT, commandTimeout: WAIT, retryStrategy: () => null });
  let cause;
  client.on('error', (err) => (cause = err));
  try {
    await client.connect();
    const policy = /maxmemory_policy:(\S+)/.exec(await client.info('memory'))?.[1];
    if (policy && policy !== 'noeviction') fix(`Redis: answers, but may throw jobs away (${policy}). Set maxmemory-policy to noeviction`);
    else good('Redis: answers');
  } catch (err) {
    fix(`Redis: does not answer (${reason(cause ?? err)}). Check REDIS_URL and whether the provider lets this server in`);
  } finally {
    client.disconnect();
  }
}

async function storage() {
  const { S3_ENDPOINT, S3_REGION, S3_BUCKET: Bucket, S3_ACCESS_KEY, S3_SECRET_KEY } = env;
  if (!S3_ENDPOINT || !Bucket || !S3_ACCESS_KEY || !S3_SECRET_KEY) return;
  const s3 = new S3Client({
    endpoint: S3_ENDPOINT,
    region: S3_REGION || 'us-east-1',
    forcePathStyle: true,
    maxAttempts: 1,
    requestHandler: { connectionTimeout: WAIT, requestTimeout: WAIT },
    credentials: { accessKeyId: S3_ACCESS_KEY, secretAccessKey: S3_SECRET_KEY },
  });
  const Key = `check/${crypto.randomUUID()}`;
  try {
    const { VersionId } = await s3.send(new PutObjectCommand({ Bucket, Key, Body: 'check' }));
    const back = await (await s3.send(new GetObjectCommand({ Bucket, Key }))).Body.transformToString();
    await s3.send(new DeleteObjectCommand({ Bucket, Key, VersionId }));
    if (back !== 'check') throw new Error('it gave back something else');
    good('Storage: writing, reading and deleting work');
  } catch (err) {
    if (err?.name === 'NoSuchBucket') look(`Storage: there is no bucket ${Bucket} yet. Make it at the provider with versioning on, or the next start makes one without`);
    else fix(`Storage: does not work (${err?.name ?? 'error'}: ${reason(err)}). Check the S3_ settings and what the key may do`);
    return;
  }
  const versioning = await s3.send(new GetBucketVersioningCommand({ Bucket })).then((r) => r.Status, () => undefined);
  if (versioning === 'Enabled') good('Storage: versioning is on');
  else look('Storage: versioning is not on, or this key may not see it. Turn it on, it is the only backup of emails and attachments');
}

async function mail() {
  const { SES_REGION, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY, SMTP_URL } = env;
  if (SES_REGION) {
    // Only here, because older images do not have it.
    const { GetAccountCommand, SESv2Client } = await import('@aws-sdk/client-sesv2');
    const credentials = SES_ACCESS_KEY_ID ? { credentials: { accessKeyId: SES_ACCESS_KEY_ID, secretAccessKey: SES_SECRET_ACCESS_KEY } } : {};
    try {
      const account = await new SESv2Client({ region: SES_REGION, maxAttempts: 1, ...credentials }).send(new GetAccountCommand({}));
      if (account.ProductionAccessEnabled) good('Mail: Amazon SES accepts the key');
      else look('Mail: Amazon SES accepts the key, but only writes to addresses you verified. Ask Amazon for production access');
    } catch (err) {
      // A key that may only send is what the guide asks for. Amazon knows it, or it would say so in another way.
      if (err?.name === 'AccessDeniedException') good('Mail: Amazon SES knows the key');
      else fix(`Mail: Amazon SES does not accept the key (${reason(err)})`);
    }
  } else if (SMTP_URL) {
    const transport = nodemailer.createTransport({ url: SMTP_URL, connectionTimeout: WAIT, greetingTimeout: WAIT, socketTimeout: WAIT });
    try {
      await transport.verify();
      good('Mail: the outgoing server accepts the sign-in');
    } catch (err) {
      fix(`Mail: the outgoing server does not work (${reason(err)}). Check SMTP_URL. Some hosts block mail ports until you ask`);
    } finally {
      transport.close();
    }
  } else look('Mail: no outgoing mail is set up, so you pass invitations and new passwords on by hand');
}

/** The list of models: it needs a valid key and costs nothing. */
const MODELS = {
  openai: (key) => ['https://api.openai.com/v1/models', { Authorization: `Bearer ${key}` }],
  groq: (key) => ['https://api.groq.com/openai/v1/models', { Authorization: `Bearer ${key}` }],
  anthropic: (key) => ['https://api.anthropic.com/v1/models', { 'x-api-key': key, 'anthropic-version': '2023-06-01' }],
  gemini: (key) => ['https://generativelanguage.googleapis.com/v1beta/models', { 'x-goog-api-key': key }],
};

async function ai(provider, key) {
  if (!key || !MODELS[provider]) return;
  const [url, headers] = MODELS[provider](key);
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(WAIT) });
    if (res.ok) good(`AI: ${provider} accepts the key. Whether the account has credit shows with the first request`);
    // Gemini answers 400 to a wrong key.
    else if ([400, 401, 403].includes(res.status)) fix(`AI: ${provider} refuses the key (${res.status}). Make a new one there`);
    else look(`AI: ${provider} answered ${res.status}. Try again in a few minutes`);
  } catch (err) {
    fix(`AI: ${provider} cannot be reached from this server (${reason(err.cause ?? err)})`);
  }
}

settings();
await database();
await redis();
await storage();
await mail();
await ai(env.LLM_PRIMARY_PROVIDER, env.LLM_PRIMARY_API_KEY);
await ai(env.LLM_FALLBACK_PROVIDER, env.LLM_FALLBACK_API_KEY);
// A connection that hangs must not keep the check open.
process.exit();
