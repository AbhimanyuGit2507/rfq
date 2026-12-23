export const QUEUES = {
  INTAKE: 'intake',
  UNDERSTAND: 'understand',
  CUSTOMERS: 'customers',
  MATCH: 'match',
  PRICE: 'price',
  RULES: 'rules',
  NOTIFY: 'notify',
  ORDERS: 'orders',
  SOURCING: 'sourcing',
  FOLLOWUPS: 'followups',
  CATALOG: 'catalog',
  EXPORT: 'export',
} as const;

export const DEFAULT_JOB_OPTS = {
  attempts: 5,
  backoff: {
    type: 'exponential',
    delay: 2000,
  },
  removeOnComplete: { count: 1000 },
  removeOnFail: false,
} as const;

