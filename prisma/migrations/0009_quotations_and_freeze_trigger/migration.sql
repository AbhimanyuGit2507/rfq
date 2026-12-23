-- Migration 009: Quotations, immutable versions, lines, exceptions, freeze trigger (§8.4, ADR-013)
CREATE TABLE public.quote_sequences (
  tenant_id  uuid PRIMARY KEY,
  year       int NOT NULL,
  last_value int NOT NULL DEFAULT 0
);

CREATE TABLE public.quotations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  rfq_id          uuid,
  quote_number    text NOT NULL,
  customer_id     uuid,
  owner_user_id   uuid,
  current_version int NOT NULL DEFAULT 1,
  status          text NOT NULL CHECK (status IN ('draft','in_review','awaiting_approval','approved','sent','superseded')),
  outcome         text CHECK (outcome IN ('won','lost','expired')),
  outcome_reason  text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, quote_number),
  UNIQUE (tenant_id, id)
);
CREATE INDEX quotations_tenant_status_idx ON public.quotations (tenant_id, status);

CREATE TABLE public.quote_versions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  quotation_id     uuid NOT NULL,
  version          int NOT NULL,
  status           text NOT NULL CHECK (status IN ('draft','in_review','awaiting_approval','approved','sent','superseded')),
  row_version      int NOT NULL DEFAULT 1,
  header           jsonb NOT NULL,
  freight          jsonb,
  subtotal         numeric(18,6),
  freight_amount   numeric(18,6),
  total            numeric(18,6),
  blended_margin   numeric(9,6),
  prices_live      boolean NOT NULL DEFAULT false,
  live_snapshot_at timestamptz,
  frozen_at        timestamptz,
  submitted_by     uuid,
  approved_by      uuid,
  approved_at      timestamptz,
  approval_note    text,
  sent_at          timestamptz,
  sent_by          uuid,
  pdf_key          text,
  pdf_sha256       char(64),
  pdf_template_ver text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, quotation_id) REFERENCES public.quotations (tenant_id, id),
  UNIQUE (tenant_id, quotation_id, version),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.quote_lines (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL,
  version_id           uuid NOT NULL,
  line_no              int NOT NULL,
  rfq_line_id          uuid,
  raw_buyer_text       text,
  catalog_item_id      uuid,
  sku_snapshot         text,
  mpn_snapshot         text,
  description_snapshot text,
  requested_qty        numeric(18,4),
  requested_uom        text,
  qty                  numeric(18,4) NOT NULL,
  uom                  text NOT NULL,
  conversion_factor    numeric(18,6) NOT NULL DEFAULT 1,
  base_qty             numeric(18,4) NOT NULL,
  unit_price           numeric(18,6) NOT NULL,
  price_source         text NOT NULL CHECK (price_source IN ('ERP_CONTRACT','LOCAL_RULE','CATALOG_TIER','CATALOG_BASE','MANUAL','VENDOR_QUOTE')),
  price_source_ref     text,
  price_explanation    text,
  unit_cost            numeric(18,6),
  cost_source          text,
  extended_price       numeric(18,6) NOT NULL,
  margin               numeric(9,6),
  lead_time_days       int,
  stock_available      numeric(18,4),
  match_stage          text CHECK (match_stage IN ('EXACT','ALIAS_CUSTOMER','ALIAS_TENANT','RETRIEVAL','MANUAL')),
  match_confidence     numeric(4,3),
  alternatives         jsonb,
  is_freight           boolean NOT NULL DEFAULT false,
  note                 text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, version_id) REFERENCES public.quote_versions (tenant_id, id),
  UNIQUE (tenant_id, version_id, line_no),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.quote_exceptions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  version_id  uuid NOT NULL,
  line_id     uuid,
  code        text NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('info','warning','critical')),
  message     text NOT NULL,
  data        jsonb,
  resolved_at timestamptz,
  resolved_by uuid,
  resolution  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, version_id) REFERENCES public.quote_versions (tenant_id, id)
);
CREATE INDEX quote_exceptions_version_idx ON public.quote_exceptions (tenant_id, version_id);

CREATE OR REPLACE FUNCTION public.enforce_frozen_quote_version()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.frozen_at IS NOT NULL THEN
      RAISE EXCEPTION 'Cannot delete frozen quote version %', OLD.id;
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.frozen_at IS NOT NULL THEN
    IF NEW.quotation_id IS DISTINCT FROM OLD.quotation_id
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.row_version IS DISTINCT FROM OLD.row_version
       OR NEW.header IS DISTINCT FROM OLD.header
       OR NEW.freight IS DISTINCT FROM OLD.freight
       OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
       OR NEW.freight_amount IS DISTINCT FROM OLD.freight_amount
       OR NEW.total IS DISTINCT FROM OLD.total
       OR NEW.blended_margin IS DISTINCT FROM OLD.blended_margin
       OR NEW.prices_live IS DISTINCT FROM OLD.prices_live
       OR NEW.live_snapshot_at IS DISTINCT FROM OLD.live_snapshot_at
       OR NEW.frozen_at IS DISTINCT FROM OLD.frozen_at
       OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by THEN
      RAISE EXCEPTION 'Quote version % is frozen and cannot be edited', OLD.id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_quote_versions_freeze
  BEFORE UPDATE OR DELETE ON public.quote_versions
  FOR EACH ROW EXECUTE FUNCTION public.enforce_frozen_quote_version();

CREATE OR REPLACE FUNCTION public.enforce_frozen_quote_lines()
RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_frozen timestamptz;
  v_vid uuid;
BEGIN
  v_vid := COALESCE(NEW.version_id, OLD.version_id);
  SELECT frozen_at INTO v_frozen FROM public.quote_versions WHERE id = v_vid;
  IF v_frozen IS NOT NULL THEN
    RAISE EXCEPTION 'Quote version % is frozen; lines are immutable', v_vid;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_quote_lines_freeze
  BEFORE INSERT OR UPDATE OR DELETE ON public.quote_lines
  FOR EACH ROW EXECUTE FUNCTION public.enforce_frozen_quote_lines();

