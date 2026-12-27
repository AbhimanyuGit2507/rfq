import { sayValue } from '@cd/vertical-packs';

const DEPARTMENT = /^(?:purchasing|purchase|procurement|buyers?|buying|sales|orders?|accounts?|accounting|info|office|admin|maintenance|quotes?|rfqs?|the|team)$/i;

/** What to call somebody in an email, or null when their name is not a person's. */
export function firstName(name: string | null | undefined): string | null {
  if (!name || name.includes('@')) return null;
  const [last, first] = name.split(',');
  const word = (first ?? last!).trim().split(/\s+/)[0] ?? '';
  return word && !DEPARTMENT.test(word) ? word : null;
}

/** "January 26, 2027" for a day written 2027-01-26. */
export const longDate = (day: string): string => {
  const at = new Date(`${day.slice(0, 10)}T12:00:00Z`);
  return Number.isNaN(at.getTime()) ? day : at.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
};

export const inMoney = (amount: { toString(): string } | null | undefined, currency: string | null | undefined): string =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency: currency ?? 'USD' }).format(Number(amount ?? 0));

const listed = (words: string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

/** What a buyer left open, by the likeliest items for their line. */
export function notSaid(alternatives: unknown): string {
  const [likely] = (Array.isArray(alternatives) ? alternatives : []) as Array<{ evidence?: Array<{ attribute: string; state: string; reliability?: string }> }>;
  const open = (likely?.evidence ?? [])
    .filter((e) => (e.state === 'not_stated' || e.state === 'buyer_ambiguous' || e.state === 'buyer_less_specific') && e.reliability !== 'low')
    .map((e) => sayValue(e.attribute));
  return open.length ? `the ${listed([...new Set(open)].slice(0, 4))}` : 'the part number, or a fuller description,';
}
