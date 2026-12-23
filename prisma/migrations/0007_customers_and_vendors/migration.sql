-- Migration 007: Customers, contacts, ship-tos, item history, vendors (§8.4)
CREATE TABLE public.customers (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  erp_customer_id     text NOT NULL,
  name                text NOT NULL,
  email_domains       text[] NOT NULL DEFAULT '{}',
  price_level         text,
  terms               text,
  tax_code            text,
  credit_limit_cache  numeric(18,6),
  open_balance_cache  numeric(18,6),
  credit_hold_cache   boolean NOT NULL DEFAULT false,
  credit_cached_at    timestamptz,
  is_active           boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, erp_customer_id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX customers_tenant_name_trgm ON public.customers USING gin (name gin_trgm_ops);

CREATE TABLE public.customer_contacts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  customer_id uuid NOT NULL,
  name        text,
  email_norm  text,
  phone_e164  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES public.customers (tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX customer_contacts_email_idx ON public.customer_contacts (tenant_id, email_norm);

CREATE TABLE public.customer_ship_tos (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  customer_id uuid NOT NULL,
  erp_ref     text,
  address     jsonb NOT NULL DEFAULT '{}',
  raw         text NOT NULL,
  is_default  boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES public.customers (tenant_id, id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.customer_item_history (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  customer_id     uuid NOT NULL,
  catalog_item_id uuid NOT NULL,
  avg_qty         numeric(18,4) NOT NULL DEFAULT 0,
  last_qty        numeric(18,4),
  last_price      numeric(18,6),
  last_date       date,
  order_count     int NOT NULL DEFAULT 0,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES public.customers (tenant_id, id),
  FOREIGN KEY (tenant_id, catalog_item_id) REFERENCES public.catalog_items (tenant_id, id),
  UNIQUE (tenant_id, customer_id, catalog_item_id)
);

CREATE TABLE public.vendors (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL,
  erp_vendor_id        text NOT NULL,
  name                 text NOT NULL,
  emails               text[] NOT NULL DEFAULT '{}',
  preferred_categories text[] NOT NULL DEFAULT '{}',
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, erp_vendor_id),
  UNIQUE (tenant_id, id)
);

