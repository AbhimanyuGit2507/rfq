import type { Response } from 'express';
import { getConfig } from '../../common/config.js';

export function setSessionCookie(res: Response, sessionToken: string): void {
  const cfg = getConfig();
  const isProd = cfg.APP_BASE_URL.startsWith('https://');
  res.cookie('cd_session', sessionToken, {
    httpOnly: true,
    secure: isProd || cfg.AUTH_COOKIE_SAMESITE === 'none',
    sameSite: cfg.AUTH_COOKIE_SAMESITE,
    path: '/',
    maxAge: 7 * 24 * 60 * 60 * 1000,
    ...(cfg.COOKIE_DOMAIN ? { domain: cfg.COOKIE_DOMAIN } : {}),
  });
}


/** Ties the answer of Google or Microsoft to the browser that asked, so that nobody can sign others in as themselves. */
export const SIGN_IN_COOKIE = 'cd_sso';

export function setSignInCookie(res: Response, value: string): void {
  const cfg = getConfig();
  res.cookie(SIGN_IN_COOKIE, value, {
    httpOnly: true,
    secure: cfg.APP_BASE_URL.startsWith('https://') || cfg.AUTH_COOKIE_SAMESITE === 'none',
    sameSite: cfg.AUTH_COOKIE_SAMESITE,
    path: '/',
    maxAge: 10 * 60 * 1000,
  });
}
