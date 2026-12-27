import { z } from 'zod';

const Hex64 = z.string().regex(/^[0-9a-fA-F]{64}$/, 'Must be exactly 64 hex chars (32 bytes)');

export const LLM_TASK_NAMES = [
  'classify',
  'map_columns',
  'extract_lines',
  'extract_header',
  'read_changes',
  'read_scan',
  'enrich_item',
  'rerank',
  'draft_clarification',
  'draft_followup_opener',
  'parse_vendor_reply',
  'assistant',
] as const;
export type LlmTaskName = (typeof LLM_TASK_NAMES)[number];

export const LLM_EFFORTS = ['low', 'medium', 'high'] as const;
export type LlmEffort = (typeof LLM_EFFORTS)[number];

/** Parses "task=value, task=value" and rejects unknown tasks, so a typo cannot be silently ignored. */
function perTask<V extends string>(value: z.ZodType<V>) {
  return z
    .string()
    .optional()
    .default('')
    .transform((raw, ctx) => {
      const out: Partial<Record<LlmTaskName, V>> = {};
      for (const entry of raw.split(',').map((e) => e.trim()).filter(Boolean)) {
        const eq = entry.indexOf('=');
        const task = z.enum(LLM_TASK_NAMES).safeParse(entry.slice(0, Math.max(eq, 0)).trim());
        const parsed = value.safeParse(entry.slice(eq + 1).trim());
        if (eq < 1 || !task.success || !parsed.success) {
          ctx.addIssue({ code: 'custom', message: `Expected "task=value" with a known task and value, got "${entry}"` });
          return z.NEVER;
        }
        out[task.data] = parsed.data;
      }
      return out;
    });
}

const BaseEnvSchema = z.object({
  NODE_ENV: z.string().optional().default('development'),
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
  // Set to let reps send from their own mailbox. Without them the app offers copy and paste only.
  GOOGLE_OAUTH_CLIENT_ID: z.string().optional().default(''),
  GOOGLE_OAUTH_CLIENT_SECRET: z.string().optional().default(''),
  MICROSOFT_OAUTH_CLIENT_ID: z.string().optional().default(''),
  MICROSOFT_OAUTH_CLIENT_SECRET: z.string().optional().default(''),
  TOKEN_ENCRYPTION_KEY_PREVIOUS: Hex64.optional().or(z.literal('')),
  SESSION_SECRET: z.string().min(32),
  APP_BASE_URL: z.string().url(),
  WEB_BASE_URL: z.string().url(),
  CORS_ORIGINS: z.string().min(1),
  /** Only for an installation that runs beside its ERP: lets it be reached by http and inside the network. */
  ERP_ALLOW_PRIVATE_HOSTS: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
  /** How many proxies in front of the API add the caller's address (X-Forwarded-For). 0 = none. */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  COOKIE_DOMAIN: z.string().optional().default(''),
  AUTH_COOKIE_SAMESITE: z.enum(['lax', 'none']).default('lax'),
  SIDECAR_URL: z.string().url(),
  INTERNAL_API_KEY: z.string().min(16),
  INTAKE_DOMAIN: z.string().min(3),
  INBOUND_MAIL_WEBHOOK_SECRET: z.string().min(8),
  LLM_PRIMARY_PROVIDER: z.enum(['mock', 'openai', 'anthropic', 'gemini', 'groq']).default('mock'),
  LLM_PRIMARY_API_KEY: z.string().optional().default(''),
  /** Empty = the provider's per-task defaults (modules/llm/model-routing.ts). */
  LLM_PRIMARY_MODEL: z.string().optional().default(''),
  /** Optional second real provider. */
  LLM_FALLBACK_PROVIDER: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.enum(['none', 'mock', 'openai', 'anthropic', 'gemini', 'groq']).default('none'),
  ),
  LLM_FALLBACK_API_KEY: z.string().optional().default(''),
  LLM_FALLBACK_MODEL: z.string().optional().default(''),
  /** Primary-provider overrides, e.g. "read_scan=model-id,classify=model-id". */
  LLM_TASK_MODELS: perTask(z.string().min(1)),
  /** Reasoning effort per task where the provider supports it, e.g. "rerank=high". */
  LLM_TASK_EFFORT: perTask<LlmEffort>(z.enum(LLM_EFFORTS)),
  /** Most model calls and dollars one workspace may use in 24 hours. A flood of mail stops here, not on the bill. */
  LLM_DAILY_CALL_LIMIT: z.coerce.number().int().positive().default(5_000),
  LLM_DAILY_USD_LIMIT: z.coerce.number().positive().default(50),
  /** The same for all workspaces and the assistant together. */
  LLM_TOTAL_DAILY_USD_LIMIT: z.coerce.number().positive().default(300),
  /** Most model calls for one request. */
  LLM_REQUEST_CALL_LIMIT: z.coerce.number().int().positive().default(300),
  /** Most emails read from one address within an hour, when it is not a customer's. */
  SENDER_HOURLY_LIMIT: z.coerce.number().int().positive().default(60),
  // The assistant has a limit of its own, so that questions never use up what buyers' emails need.
  ASSISTANT_DAILY_CALL_LIMIT: z.coerce.number().int().positive().default(1_000),
  ASSISTANT_DAILY_USD_LIMIT: z.coerce.number().positive().default(10),
  EMBEDDING_DIMENSIONS: z.coerce.number().int().default(1024),
  ERROR_TRACKING_DSN: z.string().optional().default(''),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** The mail account Counterdesk itself writes from: invitations and password links. Empty = links are shown to the admin. */
  SMTP_URL: z.string().optional().default(''),
  MAIL_FROM: z.string().optional().default(''),
  /** Amazon SES instead of SMTP_URL. Used as soon as the region is set. Without keys, the role of the server it runs on counts. */
  SES_REGION: z.string().trim().optional().default(''),
  SES_ACCESS_KEY_ID: z.string().trim().optional().default(''),
  SES_SECRET_ACCESS_KEY: z.string().trim().optional().default(''),
  /** The configuration set whose events go to the topic below. */
  SES_CONFIGURATION_SET: z.string().trim().optional().default(''),
  /** The SNS topic that bounces and complaints come from. Messages of any other topic are refused. */
  SES_SNS_TOPIC_ARN: z.string().trim().optional().default(''),
  /** Who product updates come from. Empty = MAIL_FROM. */
  UPDATES_FROM: z.string().trim().optional().default(''),
  /** How fast product updates go out. Has to stay below the rate the mail account allows. */
  MAIL_PER_SECOND: z.coerce.number().positive().max(500).default(10),
  /** The company behind Counterdesk. US law wants its postal address in every product update, so none go out without it. */
  COMPANY_NAME: z.string().trim().optional().default(''),
  COMPANY_ADDRESS: z.string().trim().optional().default(''),
  /** Where the pilot form on the public site sends to. Empty = the site says that pilots are not open. */
  PILOT_REQUESTS_TO: z.string().optional().default(''),
  /** Shown to customers next to their plan. */
  SUPPORT_EMAIL: z.string().optional().default(''),
  STRIPE_WEBHOOK_SECRET: z.string().optional().default(''),
  INTUIT_WEBHOOK_VERIFIER_TOKEN: z.string().optional().default(''),
  META_VERIFY_TOKEN: z.string().optional().default(''),
  META_APP_SECRET: z.string().optional().default(''),
  GRAPH_WEBHOOK_CLIENT_STATE: z.string().optional().default(''),
  /** Shared secret for the Gmail push route (sent as ?token=), whose payload is not signed. */
  GMAIL_WEBHOOK_TOKEN: z.string().optional().default(''),
  /** Verifies X-Twilio-Signature on the SMS route. */
  TWILIO_AUTH_TOKEN: z.string().optional().default(''),
});

/** Values from .env.example. This repository can be read by others, so none of them is a secret. */
const DEV_VALUES: Partial<Record<keyof z.infer<typeof BaseEnvSchema>, RegExp>> = {
  DATABASE_URL: /_dev_password\b/,
  DATABASE_MIGRATE_URL: /_dev_password\b/,
  S3_ACCESS_KEY: /^minioadmin$/,
  S3_SECRET_KEY: /^minioadmin$/,
  TOKEN_ENCRYPTION_KEY: /^(0123456789abcdef){4}$/i,
  SESSION_SECRET: /^dev-session-secret/,
  INTERNAL_API_KEY: /^dev-internal-/,
  INBOUND_MAIL_WEBHOOK_SECRET: /^dev-inbound-/,
};

export const EnvSchema = BaseEnvSchema.superRefine((env, ctx) => {
  const fail = (field: string, message: string) =>
    ctx.addIssue({ code: 'custom', path: [field], message });

  if (env.NODE_ENV === 'production') {
    for (const [field, dev] of Object.entries(DEV_VALUES) as Array<[keyof typeof DEV_VALUES, RegExp]>) {
      if (dev.test(String(env[field] ?? ''))) fail(field, 'still has the development value from .env.example; set your own');
    }
  }
  if (env.ERROR_TRACKING_DSN && !/^https?:\/\/[^@/]+@[^/]+\/.*\d+$/.test(env.ERROR_TRACKING_DSN)) {
    fail('ERROR_TRACKING_DSN', 'has to look like https://<key>@<host>/<project number>');
  }

  if (env.SMTP_URL && !env.MAIL_FROM) fail('MAIL_FROM', 'required when SMTP_URL is set, for example: Counterdesk <hello@your-domain>');

  if (env.SES_REGION && !env.MAIL_FROM) fail('MAIL_FROM', 'required when SES_REGION is set, for example: Counterdesk <hello@your-domain>');
  if (env.SES_REGION && !/^[a-z]{2}(-[a-z]+)+-\d$/.test(env.SES_REGION)) fail('SES_REGION', 'has to be an AWS region such as us-east-1');
  if (Boolean(env.SES_ACCESS_KEY_ID) !== Boolean(env.SES_SECRET_ACCESS_KEY)) fail('SES_SECRET_ACCESS_KEY', 'SES_ACCESS_KEY_ID and SES_SECRET_ACCESS_KEY belong together: set both or neither');
  if (env.SES_SNS_TOPIC_ARN && !/^arn:aws[a-z-]*:sns:[a-z0-9-]+:\d{12}:[\w-]+$/.test(env.SES_SNS_TOPIC_ARN)) fail('SES_SNS_TOPIC_ARN', 'has to look like arn:aws:sns:us-east-1:123456789012:counterdesk-mail');

  if (env.PILOT_REQUESTS_TO && !env.SMTP_URL && !env.SES_REGION) fail('PILOT_REQUESTS_TO', 'needs SMTP_URL or SES_REGION, because pilot requests go out by email');

  if (env.LLM_PRIMARY_PROVIDER === 'mock') {
    if (env.NODE_ENV === 'production') {
      fail('LLM_PRIMARY_PROVIDER', 'the mock provider is for tests and local development; set a real provider in production');
    }
  } else {
    if (!env.LLM_PRIMARY_API_KEY) fail('LLM_PRIMARY_API_KEY', `required when the provider is ${env.LLM_PRIMARY_PROVIDER}`);
    if (env.LLM_FALLBACK_PROVIDER === 'mock') {
      fail('LLM_FALLBACK_PROVIDER', 'a real provider must not fall back to mock; use another real provider or none');
    }
  }
  if (env.LLM_FALLBACK_PROVIDER !== 'none' && env.LLM_FALLBACK_PROVIDER !== 'mock' && !env.LLM_FALLBACK_API_KEY) {
    fail('LLM_FALLBACK_API_KEY', `required when the fallback provider is ${env.LLM_FALLBACK_PROVIDER}`);
  }
  if (env.LLM_PRIMARY_PROVIDER === 'gemini' && !env.LLM_PRIMARY_MODEL) {
    fail('LLM_PRIMARY_MODEL', 'required for gemini (no built-in default)');
  }
  if (env.LLM_FALLBACK_PROVIDER === 'gemini' && !env.LLM_FALLBACK_MODEL) {
    fail('LLM_FALLBACK_MODEL', 'required for gemini (no built-in default)');
  }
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

