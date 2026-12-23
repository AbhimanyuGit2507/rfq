-- Migration 006: Catalog, generated columns, vector column, uom_codes, imports, customer_part_numbers (§8.4, ADR-011)
CREATE TABLE public.catalog_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  erp_item_id         text NOT NULL,
  sku                 text NOT NULL,
  sku_norm            text NOT NULL,
  mpn                 text,
  mpn_norm            text,
  upc                 text,
  item_type           text NOT NULL DEFAULT 'inventory',
  name                text NOT NULL,
  description         text,
  category_code       text,
  brand               text,
  specs               jsonb NOT NULL DEFAULT '{}',
  specs_overrides     jsonb NOT NULL DEFAULT '{}',
  base_uom            text NOT NULL DEFAULT 'EA',
  uom_conversions     jsonb NOT NULL DEFAULT '[]',
  list_price          numeric(18,6),
  standard_cost       numeric(18,6),
  cost_updated_at     timestamptz,
  qty_on_hand_cache   numeric(18,4),
  qty_available_cache numeric(18,4),
  stock_cached_at     timestamptz,
  is_active           boolean NOT NULL DEFAULT true,
  superseded_by       uuid,
  text_hash           char(64),
  embedding           vector(1024),
  embedding_model     text,
  search_text         text GENERATED ALWAYS AS (
    lower(sku || ' ' || coalesce(mpn,'') || ' ' || name || ' ' || coalesce(description,'') || ' ' || coalesce(brand,''))
  ) STORED,
  search_tsv          tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', sku || ' ' || coalesce(mpn,'') || ' ' || name || ' ' || coalesce(description,'') || ' ' || coalesce(brand,''))
  ) STORED,
  erp_synced_at       timestamptz NOT NULL DEFAULT now(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, erp_item_id),
  UNIQUE (tenant_id, sku),
  UNIQUE (tenant_id, id)
);

CREATE INDEX catalog_items_tenant_active ON public.catalog_items (tenant_id) WHERE is_active;
CREATE INDEX catalog_items_sku_norm      ON public.catalog_items (tenant_id, sku_norm);
CREATE INDEX catalog_items_mpn_norm      ON public.catalog_items (tenant_id, mpn_norm);
CREATE INDEX catalog_items_upc           ON public.catalog_items (tenant_id, upc);
CREATE INDEX catalog_items_trgm          ON public.catalog_items USING gin (search_text gin_trgm_ops);
CREATE INDEX catalog_items_tsv           ON public.catalog_items USING gin (search_tsv);
CREATE INDEX catalog_items_specs         ON public.catalog_items USING gin (specs jsonb_path_ops);

CREATE TABLE public.uom_codes (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL,
  raw_code   text NOT NULL,
  norm_code  text NOT NULL,
  ambiguous  boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, raw_code),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.catalog_imports (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL,
  kind              text NOT NULL DEFAULT 'catalog' CHECK (kind IN ('catalog','price_list')),
  mode              text NOT NULL DEFAULT 'full' CHECK (mode IN ('full','delta')),
  file_key          text NOT NULL,
  mapping           jsonb NOT NULL DEFAULT '{}',
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','mapped','processing','completed','failed')),
  total_rows        int NOT NULL DEFAULT 0,
  valid_rows        int NOT NULL DEFAULT 0,
  rejected_rows     int NOT NULL DEFAULT 0,
  reject_report_key text,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.customer_part_numbers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  customer_id      uuid NOT NULL,
  part_number_norm text NOT NULL,
  part_number_raw  text NOT NULL,
  catalog_item_id  uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, catalog_item_id) REFERENCES public.catalog_items (tenant_id, id),
  UNIQUE (tenant_id, customer_id, part_number_norm),
  UNIQUE (tenant_id, id)
);

