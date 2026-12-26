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
  MARGIN_OVER_COST: 'Margin over cost',
  PRICE_LEVEL: 'Price level',
  QTY_BREAK: 'Quantity breaks',
});

export const activityName = lookup({
  'auth.login': 'Signed in',
  'auth.logout': 'Signed out',
  'auth.password_set': 'New password chosen',
  'auth.mfa_enabled': 'Sign-in codes turned on',
  'auth.mfa_replaced': 'Sign-in codes moved to another phone',
  'user.create': 'Person added',
  'user.invite': 'Invited',
  'user.invite_withdrawn': 'Invitation taken back',
  'user.hand_over': 'Work handed over',
  'customer.rep': 'Rep of a customer changed',
  'user.password_link': 'Password link made',
  'user.two_step_reset': 'Sign-in codes turned off for someone',
  'list.import': 'Customers or prices added from a file',
  'customer.memory_on': 'Learning turned on for a customer',
  'customer.memory_off': 'Learning turned off for a customer',
  'customer.memory_removed': 'One thing about a customer forgotten',
  'customer.memory_wiped': 'Everything learned from a customer forgotten',
  'quote.approved': 'Quote approved',
  'quote.awaiting_approval': 'Quote sent to a manager',
  'quote.draft': 'Quote sent back to the rep',
  'quote.emailed': 'Quote emailed',
  'quote.new_version': 'New version of a quote started',
  'quote.rejected': 'Quote sent back to the rep',
  'order.approved': 'Order approved',
  'order.linked': 'Order linked to its quote',
  'erp.connect': 'ERP connected',
  'erp.export': 'Saved to a file for the ERP',
  'erp.charge_mapping': 'ERP freight item chosen',
  'export.created': 'Workspace data downloaded',
  'settings.update': 'Settings changed',
  'thresholds.update': 'Approval rules changed',
  'user.update': 'Person changed',
  'mailbox.create': 'Email address created',
  'mail.connected': 'Mailbox connected',
  'price_rule.create': 'Price rule added',
  'price_rule.update': 'Price rule changed',
  'price_rule.delete': 'Price rule removed',
  'copilot.chat': 'Assistant asked',
  'copilot.document_ingested': 'File given to the assistant',
  'assistant.asked': 'Assistant asked',
  'assistant.confirmed': 'Change by the assistant confirmed',
  'assistant.undone': 'Change by the assistant taken back',
  'assistant.document_added': 'Text given to the assistant',
  'assistant.document_removed': 'Text taken from the assistant',
  'quote.outcome': 'Quote won or lost',
  'money.settled': 'Finding in the records settled',
  'money.turned_on': 'Checking the ERP records turned on',
  'money.turned_off': 'Checking the ERP records turned off',
  'rfq.clarify_drafted': 'Question for a buyer written',
  'rfq.replay': 'Request read again',
  'sourcing.vendor_quote_applied': 'Supplier price used',
  'sourcing.vendor_requests_created': 'Suppliers asked for a price',
  'quote.sent': 'Quote marked as sent',
  'quote.submitted': 'Quote sent to a manager',
  'quote.buyer_link_created': 'Buyer link made',
  'quote.buyer_link_accepted': 'Buyer accepted a quote',
  'quote.buyer_link_commented': 'Buyer asked a question',
  'quote.buyer_link_withdrawn': 'Buyer link taken back',
  'quote.buyer_changes': 'Buyer asked for changes',
});

export const meterName = lookup({ document_units: 'Documents read', lines: 'Lines quoted' });

export const specText = (key: string, value: unknown) => {
  const [name, text] = [key, String(value)].map(sayValue);
  // "grade 8" already says what it is.
  return text!.startsWith(`${name} `) ? text! : `${name} ${text}`;
};
