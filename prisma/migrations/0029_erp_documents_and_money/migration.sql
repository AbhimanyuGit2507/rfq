-- Migration 029: a copy of the ERP's invoices, bills and orders, and what the checks on it find (ADR-039)

-- 1. Nothing of this is read until an admin turns it on.
ALTER TABLE public.tenant_settings ADD COLUMN erp_records boolean NOT NULL DEFAULT false;
ALTER TABLE public.sync_cursors DROP CONSTRAINT sync_cursors_entity_check;
ALTER TABLE public.sync_cursors ADD CONSTRAINT sync_cursors_entity_check CHECK (entity IN ('catalog', 'customers', 'price_rules', 'vendors', 'documents'));

-- 2. The copy. It can be read again from the ERP at any time, so nothing in the app refers to its rows.
CREATE TABLE public.erp_documents (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('INVOICE', 'CREDIT_MEMO', 'BILL', 'VENDOR_CREDIT', 'PURCHASE_ORDER', 'SALES_ORDER')),
  erp_document_id  text NOT NULL,
  party_id         text,
  party_name       text,
  number           text,
  their_number     text,
  doc_date         date NOT NULL,
  due_date         date,
  expected_date    date,
  total            numeric(18,6) NOT NULL,
  open_amount      numeric(18,6),
  is_open          boolean NOT NULL,
  foreign_currency text,
  links            text[] NOT NULL DEFAULT '{}',
  read_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, kind, erp_document_id)
);
CREATE INDEX erp_documents_day ON public.erp_documents (tenant_id, kind, doc_date);
CREATE INDEX erp_documents_party ON public.erp_documents (tenant_id, kind, party_id, doc_date);
CREATE INDEX erp_documents_open ON public.erp_documents (tenant_id, kind, read_at) WHERE is_open;

CREATE TABLE public.erp_document_lines (
  tenant_id     uuid NOT NULL,
  document_id   uuid NOT NULL,
  line_no       int NOT NULL,
  erp_item_id   text,
  description   text,
  qty           numeric(18,6),
  uom           text,
  -- How many of the item's own unit one of `uom` is. Null when nobody can tell: then the line is compared with nothing.
  unit_size     numeric(18,6) CHECK (unit_size > 0),
  unit_price    numeric(18,6),
  amount        numeric(18,6),
  qty_received  numeric(18,6),
  qty_billed    numeric(18,6),
  qty_delivered numeric(18,6),
  PRIMARY KEY (tenant_id, document_id, line_no),
  FOREIGN KEY (tenant_id, document_id) REFERENCES public.erp_documents (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX erp_document_lines_item ON public.erp_document_lines (tenant_id, erp_item_id);

-- 3. What the checks found. `fingerprint` names the thing itself, so the same mistake is one row however often it is seen.
CREATE TABLE public.money_findings (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  kind         text NOT NULL,
  fingerprint  text NOT NULL,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dismissed', 'gone')),
  amount       numeric(18,2) NOT NULL,
  happened_on  date NOT NULL,
  proof        jsonb NOT NULL,
  first_seen   timestamptz NOT NULL DEFAULT now(),
  last_seen    timestamptz NOT NULL DEFAULT now(),
  settled_by   uuid,
  settled_at   timestamptz,
  note         text,
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, kind, fingerprint)
);
CREATE INDEX money_findings_list ON public.money_findings (tenant_id, status, kind, amount DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['erp_documents', 'erp_document_lines', 'money_findings'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO cd_app', t);
    EXECUTE format('GRANT SELECT ON public.%I TO cd_readonly_support', t);
  END LOOP;
END
$$;
