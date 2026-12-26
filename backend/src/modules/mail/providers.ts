import { getConfig } from '../../common/config.js';

export type ProviderId = 'google' | 'microsoft';

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  /** When the access token stops working, in milliseconds. */
  expiresAt: number;
}

/** The connection was refused for good: the person has to connect again. */
export class ReconnectNeeded extends Error {}

interface Provider {
  label: string;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  extra: Record<string, string>;
  client: () => { id: string; secret: string };
  send: (accessToken: string, mime: string) => Promise<Response>;
}

export const PROVIDERS: Record<ProviderId, Provider> = {
  google: {
    label: 'Gmail',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email https://www.googleapis.com/auth/gmail.send',
    extra: { access_type: 'offline', prompt: 'consent' },
    client: () => ({ id: getConfig().GOOGLE_OAUTH_CLIENT_ID, secret: getConfig().GOOGLE_OAUTH_CLIENT_SECRET }),
    send: (token, mime) =>
      fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ raw: Buffer.from(mime).toString('base64url') }),
        signal: AbortSignal.timeout(30_000),
      }),
  },
  microsoft: {
    label: 'Microsoft 365 or Outlook',
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scope: 'openid email offline_access https://graph.microsoft.com/Mail.Send',
    extra: {},
    client: () => ({ id: getConfig().MICROSOFT_OAUTH_CLIENT_ID, secret: getConfig().MICROSOFT_OAUTH_CLIENT_SECRET }),
    // Graph takes the whole message as base64 MIME.
    send: (token, mime) =>
      fetch('https://graph.microsoft.com/v1.0/me/sendMail', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'text/plain' },
        body: Buffer.from(mime).toString('base64'),
        signal: AbortSignal.timeout(30_000),
      }),
  },
};

export const isConfigured = (id: ProviderId) => Boolean(PROVIDERS[id].client().id && PROVIDERS[id].client().secret);

export const redirectUri = () => `${getConfig().WEB_BASE_URL.replace(/\/$/, '')}/connect-email`;

export async function tokenRequest(id: ProviderId, grant: Record<string, string>): Promise<Record<string, unknown>> {
  const p = PROVIDERS[id];
  const { id: clientId, secret } = p.client();
  const res = await fetch(p.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId, client_secret: secret, ...grant }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (body.error === 'invalid_grant') throw new ReconnectNeeded('The provider no longer accepts this');
  if (!res.ok) throw new Error(`${p.label} sign-in failed (${res.status})`);
  return body;
}

function toTokens(body: Record<string, unknown>, previousRefresh = ''): Tokens {
  const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : previousRefresh;
  if (typeof body.access_token !== 'string' || !refreshToken) throw new Error('The provider did not return a usable sign-in');
  return { accessToken: body.access_token, refreshToken, expiresAt: Date.now() + Number(body.expires_in ?? 3600) * 1000 };
}

/** Read from the token the provider handed to us directly over TLS, so its signature needs no check here. */
export function readIdToken(idToken: unknown): Record<string, unknown> {
  const part = typeof idToken === 'string' ? idToken.split('.')[1] : undefined;
  return part ? (JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>) : {};
}

function addressOf(idToken: unknown): string {
  const claims = readIdToken(idToken) as { email?: string; preferred_username?: string };
  return claims.email ?? claims.preferred_username ?? '';
}

export async function exchangeCode(id: ProviderId, code: string): Promise<{ tokens: Tokens; address: string }> {
  const body = await tokenRequest(id, { grant_type: 'authorization_code', code, redirect_uri: redirectUri() });
  return { tokens: toTokens(body), address: addressOf(body.id_token) };
}

export async function refreshTokens(id: ProviderId, tokens: Tokens): Promise<Tokens> {
  return toTokens(await tokenRequest(id, { grant_type: 'refresh_token', refresh_token: tokens.refreshToken }), tokens.refreshToken);
}
