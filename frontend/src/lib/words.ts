import { sayValue } from '@cd/vertical-packs/rules';

/** Stored codes, said the way a person would say them. */
const plain = (code: string) => {
  const s = code.replaceAll('_', ' ').replaceAll('.', ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
};

const lookup = (table: Record<string, string>) => (code: string) => table[code] ?? plain(code);

export const aliasSource = lookup({
  REP_ACCEPT: 'Accepted by a rep',
  REP_CORRECTION: 'Corrected by a rep',
  ADMIN: 'Added by an admin',
  ERP_IMPORT: 'From your ERP',
});

export const ruleName = lookup({
  PCT_OFF_LIST: 'Percent off list',
  FIXED_PRICE: 'Fixed price',
  COST_PLUS_PCT: 'Cost plus percent',
  PRICE_LEVEL: 'Price level',
  QTY_BREAK: 'Quantity breaks',
});

export const activityName = lookup({
  'auth.login': 'Signed in',
  'auth.logout': 'Signed out',
  'auth.password_set': 'New password chosen',
  'auth.mfa_enabled': 'Two-factor authentication turned on',
  'auth.mfa_replaced': 'Two-factor authentication moved to another phone',
  'user.create': 'User added',
  'user.invite': 'Invited',
  'user.invite_withdrawn': 'Invitation revoked',
  'user.hand_over': 'Work reassigned',
  'customer.rep': 'Rep of a customer changed',
  'user.password_link': 'Password link made',
  'user.two_step_reset': 'Two-factor authentication reset for someone',
  'list.import': 'Customers or prices added from a file',
  'customer.memory_on': 'Learning turned on for a customer',
  'customer.memory_off': 'Learning turned off for a customer',
  'customer.memory_removed': 'Customer cross-reference deleted',
  'customer.memory_wiped': 'All cross-references of a customer deleted',
  'learning.changed': 'Learning settings changed',
  'learning.import': 'Learning from past quotes',
  'learning.import_undone': 'File of past quotes removed',
  'learning.removed': 'Learned line deleted',
  'learning.wiped': 'Everything learned was deleted',
  'learning.paused': 'Learning paused itself',
  'learning.setup_asked': 'Past quotes setup requested',
  'terms.added': 'Trade term added',
  'terms.changed': 'Trade term changed',
  'terms.removed': 'Trade term deleted',
  'terms.accepted': 'Suggested term accepted',
  'terms.dismissed': 'Suggested term refused',
  'terms.file': 'Trade terms added from a file',
  'terms.shared_off': 'Shared term turned off',
  'terms.shared_on': 'Shared term turned on',
  'quote.approved': 'Quote approved',
  'quote.awaiting_approval': 'Quote sent to a manager',
  'quote.draft': 'Quote sent back to the rep',
  'quote.emailed': 'Quote emailed',
  'quote.new_version': 'New version of a quote started',
  'quote.rejected': 'Quote sent back to the rep',
  'order.approved': 'Order approved',
  'order.linked': 'Order linked to its quote',
  'erp.connect': 'ERP connected',
  'erp.export': 'Exported to a file for the ERP',
  'erp.charge_mapping': 'ERP freight item chosen',
  'export.created': 'Workspace data downloaded',
  'settings.update': 'Settings changed',
  'thresholds.update': 'Approval rules changed',
  'user.update': 'User changed',
  'mailbox.create': 'Email address created',
  'mailbox.update': 'Email address changed',
  'mailbox.delete': 'Email address removed',
  'catalog_item.update': 'Item changed',
  'price_rule.file_removed': 'Prices from files deleted',
  'mail.connected': 'Mailbox connected',
  'price_rule.create': 'Price rule added',
  'price_rule.update': 'Price rule changed',
  'price_rule.delete': 'Price rule removed',
  'copilot.chat': 'Assistant asked',
  'copilot.document_ingested': 'File given to the assistant',
  'assistant.asked': 'Assistant asked',
  'assistant.confirmed': 'Assistant change confirmed',
  'assistant.undone': 'Assistant change undone',
  'assistant.document_added': 'Assistant knowledge added',
  'assistant.document_removed': 'Assistant knowledge removed',
  'quote.outcome': 'Quote won or lost',
  'money.settled': 'ERP exception updated',
  'erp.checked': 'ERP connection checked',
  'auth.account_connected': 'Google or Microsoft account connected',
  'auth.account_disconnected': 'Google or Microsoft account disconnected',
  'money.assigned': 'ERP exception assigned',
  'money.limits': 'Exception report limits changed',
  'money.turned_on': 'Exception reports turned on',
  'money.turned_off': 'Exception reports turned off',
  'rfq.clarify_drafted': 'Question to buyer drafted',
  'rfq.clarify_sent': 'Question sent to buyer',
  'customer.edited': 'Customer details changed',
  'followup.edited': 'Follow-up text changed',
  'rfq.replay': 'Request reprocessed',
  'sourcing.vendor_quote_applied': 'Supplier cost applied',
  'sourcing.vendor_requests_created': 'Supplier pricing requested',
  'quote.sent': 'Quote marked as sent',
  'quote.submitted': 'Quote sent to a manager',
  'quote.buyer_link_created': 'Buyer link created',
  'quote.buyer_link_accepted': 'Buyer accepted a quote',
  'quote.buyer_link_commented': 'Buyer asked a question',
  'quote.buyer_link_withdrawn': 'Buyer link withdrawn',
  'quote.buyer_changes': 'Buyer asked for changes',
});

export const meterName = lookup({ document_units: 'Documents read', lines: 'Lines quoted' });

export const specText = (key: string, value: unknown) => {
  const [name, text] = [key, String(value)].map(sayValue);
  // "grade 8" already says what it is.
  return text!.startsWith(`${name} `) ? text! : `${name} ${text}`;
};

/** What a company sells, which decides how sizes, grades and materials are read. */
export const PRODUCTS = [
  ['general', 'Any products'],
  ['fasteners', 'Mostly fasteners, inch and metric'],
  ['pvf', 'Mostly pipe, valves and fittings'],
  ['electrical', 'Mostly electrical and wire'],
] as const;
