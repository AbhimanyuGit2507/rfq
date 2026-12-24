-- Migration 019: what a buyer says about a quote, every message kept (the link row only holds the last one)

CREATE TABLE public.buyer_responses (
  id           uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  quotation_id uuid        NOT NULL,
  link_id      uuid        NOT NULL,
  version      int         NOT NULL,
  action       text        NOT NULL CHECK (action IN ('accept', 'comment')),
  buyer_name   text,
  note         text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, quotation_id) REFERENCES public.quotations (tenant_id, id),
  FOREIGN KEY (tenant_id, link_id) REFERENCES public.buyer_quote_links (tenant_id, id)
);
CREATE INDEX buyer_responses_quote_idx ON public.buyer_responses (tenant_id, quotation_id, created_at DESC);

ALTER TABLE public.buyer_responses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.buyer_responses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.buyer_responses
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.buyer_responses TO cd_app;
GRANT SELECT ON public.buyer_responses TO cd_readonly_support;
