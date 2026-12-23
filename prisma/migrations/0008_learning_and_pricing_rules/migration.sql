-- Migration 008: Learning (sku_aliases with NULLS NOT DISTINCT) & customer_price_rules (§8.4)
CREATE TABLE public.sku_aliases (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  customer_id     uuid,
  raw_text_norm   text NOT NULL,
  catalog_item_id uuid NOT NULL,
  uom_hint        text,
  source          text NOT NULL CHECK (source IN ('REP_CORRECTION','REP_ACCEPT','HISTORICAL_PDF','ERP_CROSSREF','ADMIN')),
  confidence      numeric(4,3) NOT NULL,
  confirmations   int NOT NULL DEFAULT 1,
  usage_count     int NOT NULL DEFAULT 0,
  verified_by     uuid,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','conflict','retired')),
  last_used_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, catalog_item_id) REFERENCES public.catalog_items (tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE UNIQUE INDEX sku_aliases_unique_scope
  ON public.sku_aliases (tenant_id, customer_id, raw_text_norm) NULLS NOT DISTINCT;

CREATE TABLE public.customer_price_rules (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  customer_id     uuid,
  catalog_item_id uuid,
  category_code   text,
  rule_type       text NOT NULL CHECK (rule_type IN ('FIXED_PRICE','PCT_OFF_LIST','COST_PLUS_PCT','QTY_BREAK','PRICE_LEVEL')),
  rule_payload    jsonb NOT NULL,
  priority        int NOT NULL DEFAULT 100,
  effective_from  date,
  effective_to    date,
  source          text NOT NULL DEFAULT 'ADMIN' CHECK (source IN ('ADMIN','ERP_IMPORT')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (catalog_item_id IS NULL OR category_code IS NULL),
  UNIQUE (tenant_id, id)
);
CREATE INDEX customer_price_rules_lookup_idx ON public.customer_price_rules (tenant_id, customer_id, catalog_item_id, category_code);

