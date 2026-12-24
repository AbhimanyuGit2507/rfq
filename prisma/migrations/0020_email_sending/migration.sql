-- Migration 020: a rep's connected mailbox, and every email sent from it

CREATE TABLE public.mail_accounts (
  id          uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id   uuid        NOT NULL,
  user_id     uuid        NOT NULL,
  provider    text        NOT NULL CHECK (provider IN ('google', 'microsoft')),
  address     text        NOT NULL,
  tokens_enc  bytea       NOT NULL,
  status      text        NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'reconnect')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, user_id)
);

-- One row per send attempt. The key from the page stops a double click sending twice.
CREATE TABLE public.sent_emails (
  id                  uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  tenant_id           uuid        NOT NULL,
  quotation_id        uuid        NOT NULL,
  version             int         NOT NULL,
  followup_id         uuid,
  user_id             uuid        NOT NULL,
  to_address          text        NOT NULL,
  subject             text        NOT NULL,
  status              text        NOT NULL DEFAULT 'sending' -- 'unconfirmed': the provider may have the message; it is never sent again under the same key
  CHECK (status IN ('sending', 'sent', 'failed', 'unconfirmed')),
  error               text,
  idempotency_key     text        NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, idempotency_key),
  FOREIGN KEY (tenant_id, quotation_id) REFERENCES public.quotations (tenant_id, id)
);
CREATE INDEX sent_emails_quote_idx ON public.sent_emails (tenant_id, quotation_id, created_at DESC);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['mail_accounts', 'sent_emails'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO cd_app', t);
    EXECUTE format('GRANT SELECT ON public.%I TO cd_readonly_support', t);
  END LOOP;
END $$;
