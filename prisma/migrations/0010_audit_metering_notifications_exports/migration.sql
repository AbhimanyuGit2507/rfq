-- Migration 010: Audit (append-only), metering, notifications, exports (§8.4, §8.5)
CREATE TABLE public.audit_events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('user','system','job')),
  actor_id   text,
  action     text NOT NULL,
  entity     text NOT NULL,
  entity_id  text NOT NULL,
  before     jsonb,
  after      jsonb,
  request_id text,
  ip         inet,
  at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_tenant_at_idx ON public.audit_events (tenant_id, at DESC);
CREATE INDEX audit_events_entity_idx ON public.audit_events (tenant_id, entity, entity_id);

CREATE TABLE public.usage_meters (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL,
  period     char(7) NOT NULL,
  metric     text NOT NULL CHECK (metric IN ('document_units','lines','llm_cost_usd','erp_reads')),
  value      numeric(18,6) NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, period, metric)
);

CREATE TABLE public.notifications (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL,
  user_id    uuid,
  kind       text NOT NULL,
  payload    jsonb NOT NULL DEFAULT '{}',
  read_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_tenant_user_idx ON public.notifications (tenant_id, user_id, created_at DESC);

CREATE TABLE public.exports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  requested_by uuid NOT NULL,
  status       text NOT NULL CHECK (status IN ('pending','processing','completed','failed')),
  file_key     text,
  expires_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

