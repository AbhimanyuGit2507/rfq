import { z } from 'zod';

const Hex64 = z.string().regex(/^[0-9a-fA-F]{64}$/, 'Must be exactly 64 hex chars (32 bytes)');

export const EnvSchema = z.object({
  MODE: z.enum(['all', 'api', 'worker']).default('all'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  DATABASE_URL: z.string().min(1),
  DATABASE_MIGRATE_URL: z.string().optional(),
  REDIS_URL: z.string().min(1),
  S3_ENDPOINT: z.string().min(1),
  S3_BUCKET: z.string().min(1),
  S3_ACCESS_KEY: z.string().min(1),
  S3_SECRET_KEY: z.string().min(1),
  S3_REGION: z.string().default('us-east-1'),
  TOKEN_ENCRYPTION_KEY: Hex64,
  TOKEN_ENCRYPTION_KEY_PREVIOUS: Hex64.optional().or(z.literal('')),
  SESSION_SECRET: z.string().min(32),
  APP_BASE_URL: z.string().url(),
  WEB_BASE_URL: z.string().url(),
  CORS_ORIGINS: z.string().min(1),
  COOKIE_DOMAIN: z.string().optional().default(''),
  AUTH_COOKIE_SAMESITE: z.enum(['lax', 'none']).default('lax'),
  SIDECAR_URL: z.string().url(),
  INTERNAL_API_KEY: z.string().min(16),
  INTAKE_DOMAIN: z.string().min(3),
  INBOUND_MAIL_WEBHOOK_SECRET: z.string().min(8),
  LLM_PRIMARY_PROVIDER: z.enum(['mock', 'openai', 'anthropic', 'gemini']).default('mock'),
  LLM_PRIMARY_API_KEY: z.string().optional().default(''),
  LLM_PRIMARY_MODEL: z.string().default('gpt-4o-mini'),
  LLM_FALLBACK_PROVIDER: z.enum(['mock', 'openai', 'anthropic', 'gemini']).default('mock'),
  LLM_FALLBACK_API_KEY: z.string().optional().default(''),
  LLM_FALLBACK_MODEL: z.string().default('claude-3-5-haiku-latest'),
  EMBEDDING_PROVIDER: z.enum(['mock', 'openai', 'gemini']).default('mock'),
  EMBEDDING_MODEL: z.string().default('text-embedding-3-small'),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().default(1024),
  ERROR_TRACKING_DSN: z.string().optional().default(''),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  FEATURE_FLAGS: z.string().optional().default(''),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(''),
  INTUIT_WEBHOOK_VERIFIER_TOKEN: z.string().optional().default(''),
  META_VERIFY_TOKEN: z.string().optional().default(''),
  META_APP_SECRET: z.string().optional().default(''),
  GRAPH_WEBHOOK_CLIENT_STATE: z.string().optional().default(''),
  SSO_CALLBACK_SECRET: z.string().optional().default(''),
});

export type AppConfig = z.infer<typeof EnvSchema>;

let cachedConfig: AppConfig | null = null;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  cachedConfig = parsed.data;
  return cachedConfig;
}

export function getConfig(): AppConfig {
  return cachedConfig ?? loadConfig();
}

