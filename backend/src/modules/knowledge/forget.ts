import type { TenantTx } from '../tenancy/tenancy.service.js';

/**
 * What was read from quotes goes with what was learned from them. A term that an admin agreed to stays, as their own
 * decision, but no longer names the quotes it came from.
 */
export async function forgetTermsFromQuotes(tx: TenantTx, of?: { customerId: string; wording?: string }): Promise<void> {
  if (of) {
    await tx.$executeRaw`
      UPDATE public.knowledge_terms t
      SET quotes = ARRAY(SELECT q FROM unnest(t.quotes) WITH ORDINALITY AS u(q, place) WHERE NOT EXISTS (SELECT 1 FROM public.rfqs r WHERE r.id = q AND r.customer_id = ${of.customerId}::uuid) ORDER BY place),
          example = NULL
      WHERE t.source = 'quotes' AND EXISTS (SELECT 1 FROM public.rfqs r WHERE r.customer_id = ${of.customerId}::uuid AND r.id = ANY (t.quotes))
        AND (${of.wording ?? null}::text IS NULL OR position(lower(t.wordings[2]) IN lower(${of.wording ?? null}::text)) > 0)`;
  } else {
    await tx.$executeRaw`UPDATE public.knowledge_terms SET quotes = '{}', example = NULL WHERE source = 'quotes'`;
  }
  await tx.$executeRaw`DELETE FROM public.knowledge_terms WHERE source = 'quotes' AND status IN ('suggested', 'dismissed') AND cardinality(quotes) = 0`;
}
