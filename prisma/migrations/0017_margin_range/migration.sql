-- Migration 017: a price far below cost gives a margin under -1000 (a price of 0.03 on a cost of 40 is -1332),
-- which did not fit numeric(9,6). The edit failed instead of going to a manager as a margin breach.
ALTER TABLE public.quote_lines ALTER COLUMN margin TYPE numeric(20,6);
ALTER TABLE public.quote_versions ALTER COLUMN blended_margin TYPE numeric(20,6);
