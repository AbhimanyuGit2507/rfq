-- The same purchase order number from the same customer, received twice.
ALTER TABLE public.order_differences DROP CONSTRAINT order_differences_kind_check;
ALTER TABLE public.order_differences ADD CONSTRAINT order_differences_kind_check
  CHECK (kind IN ('QTY_CHANGED','NEW_LINE','MISSING_LINE','PRICE_BELOW_QUOTE','PRICE_ABOVE_QUOTE','SHIP_TO_CHANGED','QUOTE_EXPIRED','DUPLICATE_PO'));
