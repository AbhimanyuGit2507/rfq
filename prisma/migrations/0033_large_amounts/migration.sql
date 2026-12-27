-- One wrong price in a catalog, such as a barcode in the price column, made a line total too large to store,
-- and the whole request stopped. The largest quantity times the largest price fits now.
ALTER TABLE public.quote_lines ALTER COLUMN extended_price TYPE numeric(38, 6);
ALTER TABLE public.quote_versions
  ALTER COLUMN subtotal TYPE numeric(38, 6),
  ALTER COLUMN freight_amount TYPE numeric(38, 6),
  ALTER COLUMN total TYPE numeric(38, 6);
