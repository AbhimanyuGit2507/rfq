import { type AppConfig, getConfig } from './config.js';

/** The addresses the web app is served from. */
export function webOrigins(cfg: Pick<AppConfig, 'CORS_ORIGINS'> = getConfig()): string[] {
  return cfg.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean);
}
