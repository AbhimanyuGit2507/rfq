-- Prices read from a file are kept apart from prices made by hand and from the ERP's,
-- so a newer file can replace them without touching the others.
ALTER TABLE public.customer_price_rules DROP CONSTRAINT customer_price_rules_source_check;
ALTER TABLE public.customer_price_rules ADD CONSTRAINT customer_price_rules_source_check
  CHECK (source IN ('ADMIN','ERP_IMPORT','FILE_IMPORT'));
