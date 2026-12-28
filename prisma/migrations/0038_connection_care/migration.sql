-- Migration 038: what has to be remembered to keep a connection, its records and the numbers about them right

-- When a quote was won or lost. Until now nothing said so, and the day of the quote is the closest there is.
ALTER TABLE public.quotations ADD COLUMN outcome_at timestamptz;
-- The owner of the table is held to the rules of row level security too, and would see no row here.
ALTER TABLE public.quotations NO FORCE ROW LEVEL SECURITY;
UPDATE public.quotations SET outcome_at = updated_at WHERE outcome IS NOT NULL;
ALTER TABLE public.quotations FORCE ROW LEVEL SECURITY;

-- The addresses the ERP gave last, to tell a new one there from one taken off here. Null for a customer the ERP does not know.
ALTER TABLE public.customers ADD COLUMN erp_email_domains text[];

-- The plan until this month, so that last month is billed by the plan it was used on.
ALTER TABLE public.billing_subscriptions
  ADD COLUMN plan_before text,
  ADD COLUMN included_before int,
  ADD COLUMN plan_before_month char(7);

-- Which exception reports could not be finished, and when.
ALTER TABLE public.tenant_settings ADD COLUMN exception_failures jsonb NOT NULL DEFAULT '{}';
