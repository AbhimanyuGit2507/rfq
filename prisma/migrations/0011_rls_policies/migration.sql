-- Migration 011: Enable + Force Row-Level Security on ALL public tenant tables and grant cd_app (§8.2, §8.5)
DO $$
DECLARE
  tbl text;
  tenant_tables text[] := ARRAY[
    'users',
    'tenant_settings',
    'thresholds',
    'mailboxes',
    'messages',
    'attachments',
    'message_fingerprints',
    'rfqs',
    'rfq_lines',
    'stage_runs',
    'llm_calls',
    'catalog_items',
    'uom_codes',
    'catalog_imports',
    'customer_part_numbers',
    'customers',
    'customer_contacts',
    'customer_ship_tos',
    'customer_item_history',
    'vendors',
    'sku_aliases',
    'customer_price_rules',
    'quote_sequences',
    'quotations',
    'quote_versions',
    'quote_lines',
    'quote_exceptions',
    'audit_events',
    'usage_meters',
    'notifications',
    'exports'
  ];
BEGIN
  FOREACH tbl IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      tbl
    );
    IF tbl = 'audit_events' THEN
      EXECUTE 'REVOKE ALL ON public.audit_events FROM cd_app';
      EXECUTE 'GRANT SELECT, INSERT ON public.audit_events TO cd_app';
    ELSE
      EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO cd_app', tbl);
    END IF;
    EXECUTE format('GRANT SELECT ON public.%I TO cd_readonly_support', tbl);
  END LOOP;
END
$$;
