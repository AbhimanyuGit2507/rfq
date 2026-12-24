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
  'user.create': 'Person added',
  'user.password_link': 'Password link made',
  'user.two_step_reset': 'Sign-in codes turned off for someone',
  'quote.approved': 'Quote approved',
  'quote.sent': 'Quote marked as sent',
  'quote.submitted': 'Quote sent to a manager',
  'quote.buyer_link_created': 'Buyer link made',
  'quote.buyer_link_accepted': 'Buyer accepted a quote',
  'quote.buyer_link_commented': 'Buyer asked a question',
});

export const meterName = lookup({ document_units: 'Documents read', lines: 'Lines quoted' });

export const specText = (key: string, value: unknown) => {
  const [name, text] = [key, String(value)].map((t) => t.replaceAll('_', ' '));
  // "grade 8" already says what it is.
  return text!.startsWith(`${name} `) ? text! : `${name} ${text}`;
};
