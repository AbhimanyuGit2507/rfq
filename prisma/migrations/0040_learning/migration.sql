-- What a company's own quotes teach (ADR-048). All of it belongs to one workspace and is never read for another.

CREATE TABLE public.learning_imports (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  file_name   text NOT NULL,
  lines       integer NOT NULL,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

-- One line that a buyer wrote, and the item that was quoted for it.
CREATE TABLE public.learning_examples (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  customer_id     uuid,
  -- Who a file names, where that is nobody in the customer list. One stranger's wording is not everybody's.
  customer_named  text,
  wording         text NOT NULL CHECK (wording <> ''),
  catalog_item_id uuid NOT NULL,
  source          text NOT NULL CHECK (source IN ('APPROVED', 'PAST_QUOTE')),
  -- The quote it stood on, so that lines of one quote do not test each other.
  quote_ref       text NOT NULL,
  -- The line of the request, or the content of a row in a file. The same one is kept once.
  fingerprint     text NOT NULL,
  import_id       uuid,
  -- The learner filled it in and nobody changed it, so it does not teach it again.
  by_itself       boolean NOT NULL DEFAULT false,
  -- What the learner was sure of before a person decided. Null when it was not sure.
  said_item_id    uuid,
  said_use        text CHECK (said_use IN ('filled', 'check', 'offered', 'watched')),
  happened_at     timestamptz NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, fingerprint),
  FOREIGN KEY (tenant_id, customer_id) REFERENCES public.customers (tenant_id, id),
  FOREIGN KEY (tenant_id, catalog_item_id) REFERENCES public.catalog_items (tenant_id, id),
  FOREIGN KEY (tenant_id, import_id) REFERENCES public.learning_imports (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX learning_examples_latest ON public.learning_examples (tenant_id, happened_at DESC, id);
CREATE INDEX learning_examples_customer ON public.learning_examples (tenant_id, customer_id);
CREATE INDEX learning_examples_said ON public.learning_examples (tenant_id, created_at DESC) WHERE said_item_id IS NOT NULL;

CREATE TABLE public.learning_state (
  tenant_id      uuid PRIMARY KEY,
  is_on          boolean NOT NULL DEFAULT true,
  -- An admin or manager lets it fill in lines. It only does so while its test on the company's own lines is passed.
  may_fill       boolean NOT NULL DEFAULT false,
  fill_since     timestamptz,
  paused_at      timestamptz,
  proof          jsonb,
  proved_at      timestamptz,
  -- When a test was last asked for. Later than proved_at while it runs.
  test_asked_at  timestamptz,
  -- How many lines of past quotes the workspace may hold. Null for what every plan includes.
  past_lines     integer CHECK (past_lines >= 0),
  setup_asked_at timestamptz
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['learning_imports', 'learning_examples', 'learning_state'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO cd_app', t);
    EXECUTE format('GRANT SELECT ON public.%I TO cd_readonly_support', t);
    -- A backup that cannot read every table is not made at all.
    EXECUTE format('CREATE POLICY backup_reads ON public.%I FOR SELECT TO cd_backup USING (true)', t);
    EXECUTE format('GRANT SELECT ON public.%I TO cd_backup', t);
  END LOOP;
END
$$;

ALTER TABLE public.quote_lines DROP CONSTRAINT quote_lines_match_stage_check;
ALTER TABLE public.quote_lines ADD CONSTRAINT quote_lines_match_stage_check
  CHECK (match_stage IN ('EXACT','ALIAS_CUSTOMER','ALIAS_TENANT','LEARNED','RETRIEVAL','MANUAL','SUBSTITUTE'));
