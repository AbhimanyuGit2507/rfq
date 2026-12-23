-- Migration 004: Users, tenant_settings, thresholds, mailboxes (§8.4)
CREATE TABLE public.users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  name           text NOT NULL,
  email          text NOT NULL,
  role           text NOT NULL CHECK (role IN ('rep','manager','admin','readonly')),
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active','invited','disabled')),
  preferences    jsonb NOT NULL DEFAULT '{}',
  last_active_at timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, email),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.tenant_settings (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL UNIQUE,
  vertical_pack       text NOT NULL DEFAULT 'fasteners',
  vertical_pack_ver   int NOT NULL DEFAULT 1,
  branding            jsonb NOT NULL DEFAULT '{}',
  quote_validity_days int NOT NULL DEFAULT 30,
  default_freight     jsonb,
  currency            text NOT NULL DEFAULT 'USD',
  timezone            text NOT NULL DEFAULT 'America/New_York',
  send_mode           text NOT NULL DEFAULT 'copy_reply',
  feature_flags       jsonb NOT NULL DEFAULT '{}',
  rep_view_all        boolean NOT NULL DEFAULT false,
  require_ship_to     boolean NOT NULL DEFAULT false,
  require_due_date    boolean NOT NULL DEFAULT false,
  quote_seq_prefix    text NOT NULL DEFAULT 'Q',
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.thresholds (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL,
  key        text NOT NULL,
  scope      text NOT NULL CHECK (scope IN ('tenant','category')),
  scope_ref  text NOT NULL DEFAULT '',
  value      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, key, scope, scope_ref),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.mailboxes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('redirect','graph','gmail','whatsapp','upload')),
  display_address text NOT NULL,
  intake_address  text NOT NULL,
  status          text NOT NULL DEFAULT 'active' CHECK (status IN ('active','needs_redirect_fix','paused','error')),
  credentials_enc bytea,
  last_message_at timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);
CREATE INDEX mailboxes_tenant_idx ON public.mailboxes (tenant_id, kind);

