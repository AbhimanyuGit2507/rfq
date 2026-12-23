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

