import type { TenantTx } from '../tenancy/tenancy.service.js';
import { FREE_MAIL_DOMAINS } from './free-mail.js';

export interface Sender {
  sender_address: string;
  in_reply_to?: string | null;
  references_ids?: string[];
}

/**
 * Quote numbers follow each other and can be guessed, so an email that names one says nothing about who
 * wrote it. The person who asked for the quote is known by their address, or by a reply in that conversation.
 */
export async function askedForQuote(tx: TenantTx, quote: { id: string; rfq_id: string | null }, from: Sender): Promise<boolean> {
  const asked = quote.rfq_id
    ? await tx.rfq.findUnique({ where: { id: quote.rfq_id }, select: { message: { select: { sender_address: true } } } })
    : null;
  if (asked && norm(asked.message.sender_address) === norm(from.sender_address)) return true;
  const earlier = [from.in_reply_to, ...(from.references_ids ?? [])].filter((id): id is string => Boolean(id));
  if (earlier.length === 0) return false;
  const same = await tx.message.count({
    where: {
      external_message_id: { in: earlier },
      rfqs: { some: { OR: [...(quote.rfq_id ? [{ id: quote.rfq_id }] : []), { related_quote_id: quote.id }] } },
    },
  });
  return same > 0;
}

/** The same, or somebody else at the company the quote is for. */
export async function knownToQuote(tx: TenantTx, quoteId: string, from: Sender): Promise<boolean> {
  const quote = await tx.quotation.findUnique({ where: { id: quoteId }, select: { id: true, rfq_id: true, customer_id: true } });
  if (!quote) return false;
  if (await askedForQuote(tx, quote, from)) return true;
  const address = norm(from.sender_address);
  const domain = address.split('@')[1] ?? '';
  const ownDomain = domain !== '' && !FREE_MAIL_DOMAINS.has(domain);
  if (quote.customer_id) {
    if (await tx.customerContact.count({ where: { customer_id: quote.customer_id, email_norm: address } })) return true;
    if (ownDomain && (await tx.customer.count({ where: { id: quote.customer_id, email_domains: { has: domain } } }))) return true;
  }
  if (!ownDomain || !quote.rfq_id) return false;
  const asked = await tx.rfq.findUnique({ where: { id: quote.rfq_id }, select: { message: { select: { sender_address: true } } } });
  return norm(asked?.message.sender_address ?? '').endsWith(`@${domain}`);
}

const norm = (address: string) => address.trim().toLowerCase();
