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
  ERP_SYNC: 'erp-sync',
  MAINTENANCE: 'maintenance',
  EXPORT: 'export',
} as const;

/**
 * Waits 5 s, 10 s, 20 s and so on, about 85 minutes in all, so a restart or an outage at the model
 * provider passes without anyone noticing. What cannot succeed throws a FinalError and stops at once.
 */
export const DEFAULT_JOB_OPTS = {
  attempts: 11,
  backoff: {
    type: 'exponential',
    delay: 5000,
  },
  removeOnComplete: { count: 1000 },
  removeOnFail: false,
} as const;

