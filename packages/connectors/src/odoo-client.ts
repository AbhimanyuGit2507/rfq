import { createHash } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import net from 'node:net';
import { ConnCtx, ErpConnectorError } from './interface.js';

export type OdooTransport = (url: URL, body: string, timeoutMs: number) => Promise<{ status: number; text: string }>;

export interface OdooOptions {
  /** For an installation that runs beside its Odoo: allows plain http and addresses inside the network. */
  allowPrivateHosts?: boolean;
  transport?: OdooTransport;
}

const READ_TIMEOUT_MS = 30_000;
/** Odoo gives up on a request after 120 seconds, so a write that timed out here is no longer running there. */
const WRITE_TIMEOUT_MS = 125_000;
const MAX_REPLY_BYTES = 50 * 1024 * 1024;
const PRICE_CALLS_AT_ONCE = 4;

// Two lists: Node also holds an IPv4 address against the IPv6 ranges of its own list.
const notPublic4 = new net.BlockList();
const notPublic6 = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) {
  notPublic4.addSubnet(address, prefix, 'ipv4');
}
// Everything but global unicast, and the ranges in it that carry an IPv4 address or lead to a local one.
for (const [address, prefix] of [['::', 3], ['4000::', 2], ['8000::', 1], ['2001::', 32], ['2002::', 16]] as const) {
  notPublic6.addSubnet(address, prefix, 'ipv6');
}

export function isPublicAddress(address: string): boolean {
  if (net.isIPv4(address)) return !notPublic4.check(address, 'ipv4');
  return net.isIPv6(address) && !notPublic6.check(address, 'ipv6');
}

const refused = () =>
  new ErpConnectorError('USER_FIXABLE', 'ODOO_ADDRESS', 'This address is not on the public internet, so it cannot be reached from here');

/** Checks the address that is really connected to, so a name that changes between two lookups gains nothing. */
const publicLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (err, found) => {
    if (err) return callback(err, '', 0);
    const list = found as unknown as dns.LookupAddress[];
    if (list.length === 0 || list.some((a) => !isPublicAddress(a.address))) return callback(refused(), '', 0);
    if (options.all) return (callback as unknown as (e: null, all: dns.LookupAddress[]) => void)(null, list);
    callback(null, list[0]!.address, list[0]!.family);
  });
};

/** Follows no redirect: the key would go to wherever it points. */
function send(allowPrivateHosts: boolean): OdooTransport {
  return (url, body, timeoutMs) =>
    new Promise((resolve, reject) => {
      const host = url.hostname.replace(/^\[|\]$/g, '');
      if (!allowPrivateHosts && net.isIP(host) && !isPublicAddress(host)) return reject(refused());
      const req = (url.protocol === 'https:' ? https : http).request(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
          signal: AbortSignal.timeout(timeoutMs),
          ...(allowPrivateHosts ? {} : { lookup: publicLookup }),
        },
        (res) => {
          const parts: Buffer[] = [];
          let size = 0;
          res.on('data', (d: Buffer) => {
            size += d.length;
            if (size > MAX_REPLY_BYTES) req.destroy(new Error('The reply is too large'));
            else parts.push(d);
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(parts).toString('utf8') }));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(body);
    });
}

interface OdooError {
  message?: string;
  data?: { name?: string; message?: string };
}

type Model = string;
export type OdooDomain = Array<string | [string, string, unknown]>;

/**
 * Odoo numbers its records 1, 2, 3, just like customer numbers and part numbers from anywhere else, and like every
 * other Odoo. Inside the app an id therefore says which server and database it is from.
 */
export function odooIdPrefix(credentials: Record<string, unknown>): string {
  const url = String(credentials.url ?? '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/\/.*$/, '');
  const from = createHash('sha256').update(`${url}|${String(credentials.database ?? '').trim()}`).digest('hex').slice(0, 6);
  return `odoo:${from}:`;
}

/** One conversation with an Odoo server over its JSON-RPC interface, which versions 17 to 19 share. */
export class OdooClient {
  private readonly transport: OdooTransport;
  private uid: Promise<number> | null = null;
  private readonly fields = new Map<Model, Promise<Set<string>>>();
  private readonly idPrefix: string;

  constructor(
    private readonly ctx: ConnCtx,
    private readonly options: OdooOptions,
  ) {
    this.transport = options.transport ?? send(Boolean(options.allowPrivateHosts));
    this.idPrefix = odooIdPrefix(ctx.credentials);
  }

  appId(id: number): string {
    return `${this.idPrefix}${id}`;
  }

  /** Zero, which no record has, for an id that is not from this database. */
  recordId(appId: string): number {
    const id = appId.startsWith(this.idPrefix) ? appId.slice(this.idPrefix.length) : '';
    return /^\d{1,9}$/.test(id) ? Number(id) : 0;
  }

  get login(): string {
    return this.credentials().login;
  }

  version(): Promise<{ server_version: string; server_version_info: [number, ...unknown[]] }> {
    return this.rpc('common', 'version', []);
  }

  search<T>(model: Model, domain: OdooDomain, fields: string[], more: { limit?: number; order?: string; context?: object } = {}): Promise<T[]> {
    return this.call<T[]>(model, 'search_read', [domain], { fields, ...more });
  }

  /** Those of the wanted fields that this version has and this user may read. */
  async known(model: Model, wanted: string[]): Promise<string[]> {
    let all = this.fields.get(model);
    if (!all) {
      all = this.call<Record<string, unknown>>(model, 'fields_get', [], { attributes: ['type'] }).then((f) => new Set(Object.keys(f)));
      this.fields.set(model, all);
    }
    const has = await all;
    return wanted.filter((f) => has.has(f));
  }

  async call<T>(model: Model, method: string, args: unknown[], kwargs: Record<string, unknown> = {}, write = false): Promise<T> {
    const { database, apiKey } = this.credentials();
    this.uid ??= this.signIn();
    return this.rpc<T>('object', 'execute_kw', [database, await this.uid, apiKey, model, method, args, kwargs], write);
  }

  private async signIn(): Promise<number> {
    const { database, login, apiKey } = this.credentials();
    const uid = await this.rpc<number | false>('common', 'authenticate', [database, login, apiKey, {}]);
    if (!uid) throw new ErpConnectorError('FATAL', 'ODOO_AUTH_REFUSED', 'Odoo did not accept this login and API key');
    return uid;
  }

  private credentials() {
    const text = (k: string) => String(this.ctx.credentials[k] ?? '').trim();
    const [database, login, apiKey] = [text('database'), text('login'), text('apiKey')];
    if (!database || !login || !apiKey) {
      throw new ErpConnectorError('FATAL', 'ODOO_AUTH_MISSING', 'The Odoo database, login or API key is missing');
    }
    return { database, login, apiKey };
  }

  private address(): URL {
    const raw = String(this.ctx.credentials.url ?? '').trim();
    let url: URL;
    try {
      url = new URL('/jsonrpc', /^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
    } catch {
      throw new ErpConnectorError('FATAL', 'ODOO_AUTH_MISSING', 'The Odoo address is missing or not a web address');
    }
    if (url.protocol !== 'https:' && !(this.options.allowPrivateHosts && url.protocol === 'http:')) {
      throw new ErpConnectorError('USER_FIXABLE', 'ODOO_ADDRESS', 'The Odoo address has to start with https://');
    }
    url.username = '';
    url.password = '';
    return url;
  }

  private async rpc<T>(service: 'common' | 'object', method: string, args: unknown[], write = false): Promise<T> {
    const url = this.address();
    let reply: { status: number; text: string };
    try {
      reply = await this.transport(
        url,
        JSON.stringify({ jsonrpc: '2.0', method: 'call', params: { service, method, args } }),
        write ? WRITE_TIMEOUT_MS : READ_TIMEOUT_MS,
      );
    } catch (err) {
      if (err instanceof ErpConnectorError) throw err;
      const name = err instanceof Error ? err.name : '';
      if (write) {
        throw new ErpConnectorError('RETRYABLE', 'ODOO_NO_ANSWER', 'Odoo did not answer, so it is not known whether the document was saved', {
          maybeCommitted: true,
        });
      }
      throw name === 'TimeoutError' || name === 'AbortError'
        ? new ErpConnectorError('RETRYABLE', 'ODOO_TIMEOUT', 'Odoo did not answer in time', { maybeCommitted: false })
        : new ErpConnectorError('CONNECTION', 'ODOO_OFFLINE', 'Odoo could not be reached at this address');
    }
    if (reply.status === 429) {
      throw new ErpConnectorError('RETRYABLE', 'ODOO_BUSY', 'Odoo is limiting requests. Try again in a minute.', { maybeCommitted: false });
    }
    let json: { result?: T; error?: OdooError } | null;
    try {
      json = JSON.parse(reply.text) as typeof json;
    } catch {
      json = null;
    }
    if (reply.status !== 200 || !json || (json.error === undefined && json.result === undefined)) {
      throw reply.status >= 500 || write
        ? new ErpConnectorError('RETRYABLE', 'ODOO_BAD_REPLY', `Odoo answered with an error (HTTP ${reply.status})`, { maybeCommitted: write })
        : new ErpConnectorError('CONNECTION', 'ODOO_NOT_FOUND', 'There is no Odoo at this address');
    }
    if (json.error) throw toConnectorError(json.error);
    return json.result as T;
  }
}

/** Odoo undoes the whole request when it reports an error, so nothing was saved. */
function toConnectorError(error: OdooError): ErpConnectorError {
  const name = error.data?.name ?? '';
  const message = (error.data?.message ?? error.message ?? 'Odoo refused the request').split('\n')[0]!.slice(0, 300);
  const never = { maybeCommitted: false };
  if (/database .* does not exist/i.test(error.data?.message ?? '')) {
    return new ErpConnectorError('FATAL', 'ODOO_AUTH_REFUSED', 'Odoo has no database with this name', never);
  }
  if (/AccessDenied$/.test(name)) return new ErpConnectorError('FATAL', 'ODOO_AUTH_REFUSED', 'Odoo did not accept this login and API key', never);
  if (/^psycopg2\./.test(name)) return new ErpConnectorError('RETRYABLE', 'ODOO_BUSY', 'Odoo is busy. Try again in a minute.', never);
  if (/^odoo\.exceptions\./.test(name)) return new ErpConnectorError('USER_FIXABLE', 'ODOO_REFUSED', message, never);
  return new ErpConnectorError('USER_FIXABLE', 'ODOO_REFUSED', `Odoo could not do this: ${message}`, never);
}

/** Runs the work a few at a time and keeps the order. */
export async function few<T, R>(all: T[], work: (one: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(all.length);
  let next = 0;
  const lane = async () => {
    while (next < all.length) {
      const i = next++;
      out[i] = await work(all[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PRICE_CALLS_AT_ONCE, all.length) }, lane));
  return out;
}
