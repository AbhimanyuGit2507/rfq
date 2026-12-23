/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'pricing-zero-io',
      severity: 'error',
      from: { path: '^packages/pricing/src' },
      to: {
        path: '^(fs|node:fs|net|node:net|http|https|pg|ioredis|bullmq|@prisma|@aws-sdk|backend/)',
      },
    },
    {
      name: 'only-llm-imports-sdk',
      severity: 'error',
      from: { path: '^backend/src/modules/(?!llm/)' },
      to: { path: 'node_modules/(openai|@anthropic-ai|@google/genai)' },
    },
    {
      name: 'only-erp-imports-connectors',
      severity: 'error',
      from: { path: '^backend/src/modules/(?!erp/)' },
      to: { path: '^packages/connectors' },
    },
    {
      name: 'no-circular-backend-modules',
      severity: 'warn',
      from: { path: '^backend/src/modules' },
      to: { circular: true },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    tsConfig: { fileName: 'tsconfig.base.json' },
  },
};

