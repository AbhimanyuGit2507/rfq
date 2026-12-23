-- Migration 005: Intake and understanding (§8.4)
CREATE TABLE public.messages (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  mailbox_id          uuid NOT NULL,
  channel             text NOT NULL CHECK (channel IN ('REDIRECT','UPLOAD','GRAPH','GMAIL','META_WHATSAPP','SMS')),
  external_message_id text,
  in_reply_to         text,
  references_ids      text[] NOT NULL DEFAULT '{}',
  external_thread_id  text,
  sender_address      text NOT NULL,
  sender_name         text,
  to_addresses        text[] NOT NULL DEFAULT '{}',
  cc_addresses        text[] NOT NULL DEFAULT '{}',
  subject             text,
  body_text           text NOT NULL DEFAULT '',
  body_html_key       text,
  raw_key             text NOT NULL,
  received_at         timestamptz NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, mailbox_id) REFERENCES public.mailboxes (tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX messages_tenant_received_idx ON public.messages (tenant_id, received_at DESC);
CREATE INDEX messages_tenant_ext_id_idx ON public.messages (tenant_id, external_message_id);

CREATE TABLE public.attachments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  message_id  uuid NOT NULL,
  filename    text NOT NULL,
  mime_type   text NOT NULL,
  size_bytes  bigint NOT NULL,
  storage_key text NOT NULL,
  sha256      char(64) NOT NULL,
  kind        text,
  page_count  int,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, message_id) REFERENCES public.messages (tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX attachments_tenant_msg_idx ON public.attachments (tenant_id, message_id);

CREATE TABLE public.message_fingerprints (
  tenant_id   uuid NOT NULL,
  fingerprint char(64) NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('id','content')),
  message_id  uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, fingerprint),
  FOREIGN KEY (tenant_id, message_id) REFERENCES public.messages (tenant_id, id)
);

CREATE TABLE public.rfqs (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL,
  message_id          uuid NOT NULL,
  intent              text NOT NULL CHECK (intent IN ('NEW_RFQ','QUOTE_REVISION','PURCHASE_ORDER','ORDER_STATUS','VENDOR_REPLY','NOISE')),
  split_index         int NOT NULL DEFAULT 0,
  status              text NOT NULL CHECK (status IN ('received','parsing','extracted','matched','drafted','needs_attention','needs_buyer','closed','failed')),
  stage               text NOT NULL,
  customer_id         uuid,
  contact_id          uuid,
  customer_confidence numeric(4,3),
  header              jsonb NOT NULL DEFAULT '{}',
  owner_user_id       uuid,
  related_quote_id    uuid,
  failure_code        text,
  duplicate_of_id     uuid,
  received_at         timestamptz NOT NULL,
  drafted_at          timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, message_id) REFERENCES public.messages (tenant_id, id),
  UNIQUE (tenant_id, id)
);
CREATE INDEX rfqs_tenant_status_idx ON public.rfqs (tenant_id, status, received_at DESC);

CREATE TABLE public.rfq_lines (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  rfq_id          uuid NOT NULL,
  line_no         int NOT NULL,
  raw_text        text NOT NULL,
  qty             numeric(18,4),
  uom_raw         text,
  part_number_raw text,
  description_raw text,
  attributes      jsonb NOT NULL DEFAULT '{}',
  source          jsonb NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, rfq_id) REFERENCES public.rfqs (tenant_id, id),
  UNIQUE (tenant_id, rfq_id, line_no),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.stage_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  rfq_id      uuid NOT NULL,
  stage       text NOT NULL,
  attempt     int NOT NULL,
  status      text NOT NULL CHECK (status IN ('ok','failed')),
  output      jsonb,
  error       jsonb,
  started_at  timestamptz NOT NULL,
  finished_at timestamptz,
  FOREIGN KEY (tenant_id, rfq_id) REFERENCES public.rfqs (tenant_id, id)
);
CREATE INDEX stage_runs_tenant_rfq_idx ON public.stage_runs (tenant_id, rfq_id, stage);

CREATE TABLE public.llm_calls (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL,
  rfq_id         uuid,
  task           text NOT NULL,
  provider       text NOT NULL,
  model          text NOT NULL,
  prompt_version text NOT NULL,
  input_tokens   int,
  output_tokens  int,
  cost_usd       numeric(12,6),
  latency_ms     int,
  outcome        text NOT NULL CHECK (outcome IN ('ok','schema_repaired','fallback','failed')),
  response_key   text,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX llm_calls_tenant_created_idx ON public.llm_calls (tenant_id, created_at DESC);

