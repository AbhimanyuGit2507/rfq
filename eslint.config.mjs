import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    ignores: ['**/dist/**', '**/node_modules/**', '**/coverage/**', 'frontend/src/routeTree.gen.ts'],
  },
  {
    files: ['packages/pricing/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['fs', 'node:fs', 'fs/*', 'net', 'node:net', 'http', 'https', 'node:http', 'node:https', '@prisma/*', 'pg', 'ioredis', 'bullmq', 'axios', 'undici'], message: 'packages/pricing must be pure with zero I/O imports (P4 / §7.2).' },
          ],
        },
      ],
    },
  },
  {
    files: ['backend/src/modules/**/*.ts'],
    ignores: ['backend/src/modules/llm/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['openai', '@anthropic-ai/*', '@google/genai'], message: 'Only the llm module may import model provider SDKs (§7.2).' },
          ],
        },
      ],
    },
  },
  {
    files: ['backend/src/modules/**/*.ts'],
    ignores: ['backend/src/modules/erp/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['@cd/connectors', '@cd/connectors/*'], message: 'Only the erp module may import @cd/connectors (§7.2).' },
          ],
        },
      ],
    },
  },
  {
    files: ['backend/src/modules/**/*.ts'],
    ignores: [
      'backend/src/modules/platform/**/*.ts',
      'backend/src/modules/tenancy/**/*.ts',
      'backend/src/modules/auth/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: '@prisma/client', importNames: ['PrismaClient'], message: 'Tenant modules must receive tx from withTenant rather than importing PrismaClient directly (§7.2).' },
          ],
        },
      ],
    },
  },
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },
);

