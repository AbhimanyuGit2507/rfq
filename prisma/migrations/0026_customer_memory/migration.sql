-- What is remembered about a customer can be switched off and wiped (ADR-034).
ALTER TABLE public.customers ADD COLUMN memory_on boolean NOT NULL DEFAULT true;

-- A number from a list the customer or an admin gave us is not something we learned, so wiping keeps it. For
-- numbers saved before this there is no telling, and a promise to forget has to err on the side of forgetting.
ALTER TABLE public.customer_part_numbers
  ADD COLUMN source text NOT NULL DEFAULT 'LEARNED' CHECK (source IN ('LEARNED', 'LIST'));
