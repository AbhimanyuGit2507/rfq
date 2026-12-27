-- An approved order stays on the list until it is in the ERP. One handed over as a file is no longer waiting here,
-- though it is not known to be in an ERP either, so that is kept apart from its status.
ALTER TABLE public.inbound_orders ADD COLUMN exported_at timestamptz;

-- What can be uncertain about the quote an order names: whose it is, and which version was ordered.
ALTER TABLE public.order_differences DROP CONSTRAINT order_differences_kind_check;
ALTER TABLE public.order_differences ADD CONSTRAINT order_differences_kind_check
  CHECK (kind IN ('QTY_CHANGED','NEW_LINE','MISSING_LINE','PRICE_BELOW_QUOTE','PRICE_ABOVE_QUOTE','SHIP_TO_CHANGED','QUOTE_EXPIRED','DUPLICATE_PO',
    'NEWER_VERSION','QUOTE_NOT_THEIRS','ACCEPTED_ONLINE'));
