-- Search by meaning, and the words that mean the same (ADR-050). All of it belongs to one workspace.

-- What each item means, as our own model wrote it down. It stands apart from the items, so that filling it in
-- keeps nobody waiting who saves one, and an item can be found without it.
CREATE TABLE public.catalog_item_meanings (
  tenant_id       uuid NOT NULL,
  catalog_item_id uuid NOT NULL,
  -- Vectors of two models do not compare.
  model           text NOT NULL,
  -- What was read. Another name or description is read again.
  text_hash       text NOT NULL,
  meaning         halfvec(768) NOT NULL,
  PRIMARY KEY (tenant_id, catalog_item_id),
  FOREIGN KEY (tenant_id, catalog_item_id) REFERENCES public.catalog_items (tenant_id, id) ON DELETE CASCADE
);

ALTER TABLE public.tenant_document_chunks ADD COLUMN meaning halfvec(768), ADD COLUMN meaning_model text;

-- Wordings that mean the same product, material or finish, as this company uses them.
CREATE TABLE public.knowledge_terms (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  -- The company's own name for it first.
  wordings    text[] NOT NULL CHECK (cardinality(wordings) BETWEEN 2 AND 20),
  -- The same wordings in one spelling and order, so that one entry is kept once.
  fingerprint text NOT NULL,
  -- 'active' counts as the same. 'suggested' was read from quotes and counts for nothing until somebody agrees.
  -- 'dismissed' is not suggested again. 'off' takes an entry of the shared list out of use for this company.
  status      text NOT NULL CHECK (status IN ('active', 'suggested', 'dismissed', 'off')),
  source      text NOT NULL CHECK (source IN ('person', 'file', 'quotes')),
  -- The quotes a suggestion stood on, the latest twenty.
  quotes      uuid[] NOT NULL DEFAULT '{}',
  -- A line it was read from and the item that was quoted.
  example     jsonb,
  decided_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, fingerprint)
);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['catalog_item_meanings', 'knowledge_terms'] LOOP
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
