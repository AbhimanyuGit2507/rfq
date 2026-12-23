-- Migration 012: Phase 2 ERP connections, sync, write-back, Order Desk, Follow-ups, Billing (§8.4, §8.5)
CREATE TABLE public.erp_connections (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  provider        text NOT NULL CHECK (provider IN ('CSV','QBD_CONDUCTOR','NETSUITE','INTUIT','ODOO','ACUMATICA','BC_ONLINE')),
  status          text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','degraded','offline','disconnected')),
  external_ids    jsonb NOT NULL DEFAULT '{}',
  credentials_enc bytea,
  capabilities    jsonb NOT NULL DEFAULT '{}',
  max_concurrency int NOT NULL DEFAULT 1,
  health          jsonb NOT NULL DEFAULT '{}',
  last_health_at  timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.sync_cursors (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  connection_id   uuid NOT NULL,
  entity          text NOT NULL CHECK (entity IN ('catalog','customers','price_rules','vendors')),
  cursor          text,
  last_success_at timestamptz,
  FOREIGN KEY (tenant_id, connection_id) REFERENCES public.erp_connections (tenant_id, id),
  UNIQUE (tenant_id, connection_id, entity)
);

CREATE TABLE public.sync_runs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  connection_id uuid NOT NULL,
  entity        text NOT NULL,
  mode          text NOT NULL CHECK (mode IN ('full','delta','webhook')),
  status        text NOT NULL CHECK (status IN ('running','success','failed')),
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  counts        jsonb NOT NULL DEFAULT '{}',
  errors        jsonb NOT NULL DEFAULT '[]',
  FOREIGN KEY (tenant_id, connection_id) REFERENCES public.erp_connections (tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX sync_runs_tenant_started_idx ON public.sync_runs (tenant_id, started_at DESC);

CREATE TABLE public.erp_writeback_logs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  quotation_id     uuid NOT NULL,
  version          int NOT NULL,
  idempotency_key  char(64) NOT NULL,
  target_doc_type  text NOT NULL CHECK (target_doc_type IN ('ESTIMATE','SALES_ORDER')),
  dry_run_passed   boolean NOT NULL DEFAULT false,
  erp_external_id  text,
  erp_reference    text,
  status           text NOT NULL CHECK (status IN ('PENDING','SUCCESS','FAILED','NEEDS_REVIEW')),
  attempts         int NOT NULL DEFAULT 1,
  request_payload  jsonb NOT NULL DEFAULT '{}',
  response_payload jsonb,
  approved_by      uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, quotation_id) REFERENCES public.quotations (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  UNIQUE (tenant_id, id)
);
CREATE INDEX erp_writeback_logs_quote_idx ON public.erp_writeback_logs (tenant_id, quotation_id);

CREATE TABLE public.inbound_orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  rfq_id          uuid NOT NULL,
  quote_id        uuid,
  quote_version   int,
  buyer_po_number text,
  customer_id     uuid,
  header          jsonb NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','approved','written','cancelled')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, rfq_id) REFERENCES public.rfqs (tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX inbound_orders_tenant_status_idx ON public.inbound_orders (tenant_id, status);

CREATE TABLE public.inbound_order_lines (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  order_id        uuid NOT NULL,
  line_no         int NOT NULL,
  raw_text        text NOT NULL,
  qty             numeric(18,4),
  uom             text,
  unit_price      numeric(18,6),
  catalog_item_id uuid,
  quote_line_id   uuid,
  FOREIGN KEY (tenant_id, order_id) REFERENCES public.inbound_orders (tenant_id, id),
  UNIQUE (tenant_id, order_id, line_no),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.order_differences (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  order_id      uuid NOT NULL,
  order_line_id uuid,
  quote_line_id uuid,
  kind          text NOT NULL CHECK (kind IN ('QTY_CHANGED','NEW_LINE','MISSING_LINE','PRICE_BELOW_QUOTE','PRICE_ABOVE_QUOTE','SHIP_TO_CHANGED','QUOTE_EXPIRED')),
  severity      text NOT NULL CHECK (severity IN ('info','warning','critical')),
  message       text NOT NULL,
  data          jsonb,
  resolution    text,
  resolved_at   timestamptz,
  resolved_by   uuid,
  FOREIGN KEY (tenant_id, order_id) REFERENCES public.inbound_orders (tenant_id, id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.followups (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  quotation_id     uuid NOT NULL,
  step             int NOT NULL,
  due_at           timestamptz NOT NULL,
  status           text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','drafted','sent','skipped','cancelled')),
  cancelled_reason text,
  draft_subject    text,
  draft_body       text,
  sent_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, quotation_id) REFERENCES public.quotations (tenant_id, id),
  UNIQUE (tenant_id, quotation_id, step),
  UNIQUE (tenant_id, id)
);
CREATE INDEX followups_due_idx ON public.followups (tenant_id, status, due_at);

CREATE TABLE public.billing_subscriptions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id            uuid NOT NULL UNIQUE,
  provider             text NOT NULL DEFAULT 'stripe',
  external_customer_id text,
  external_sub_id      text,
  plan                 text NOT NULL DEFAULT 'pilot',
  status               text NOT NULL DEFAULT 'active' CHECK (status IN ('trialing','active','past_due','grace','cancelled')),
  included_units       int NOT NULL DEFAULT 300,
  grace_until          timestamptz,
  current_period_end   timestamptz,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

