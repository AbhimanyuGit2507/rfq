/** A complete, valid non-production environment for unit tests. */
export function testEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    REDIS_URL: 'redis://localhost:6379',
    S3_ENDPOINT: 'http://localhost:9000',
    S3_BUCKET: 'b',
    S3_ACCESS_KEY: 'k',
    S3_SECRET_KEY: 's',
    TOKEN_ENCRYPTION_KEY: 'fedcba9876543210'.repeat(4),
    SESSION_SECRET: 'unit-test-session-secret-at-least-32-bytes',
    APP_BASE_URL: 'http://localhost:3001',
    WEB_BASE_URL: 'http://localhost:5173',
    CORS_ORIGINS: 'http://localhost:5173',
    SIDECAR_URL: 'http://localhost:8001',
    INTERNAL_API_KEY: 'unit-test-internal-key',
    INTAKE_DOMAIN: 'in.test.local',
    INBOUND_MAIL_WEBHOOK_SECRET: 'unit-test-secret',
    ...overrides,
  };
}
