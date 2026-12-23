-- Migration 015: Enable + Force RLS on all Phase 2-4 tenant tables & grant cd_app
DO $$
DECLARE
  tbl text;
  new_tables text[] := ARRAY[
    'erp_connections',
    'sync_cursors',
    'sync_runs',
    'erp_writeback_logs',
    'inbound_orders',
    'inbound_order_lines',
    'order_differences',
    'followups',
    'billing_subscriptions',
    'vendor_requests',
    'vendor_request_lines',
    'vendor_quotes',
    'vendor_quote_lines',
    'tenant_documents',
    'tenant_document_chunks',
    'copilot_conversations',
    'copilot_messages',
    'buyer_quote_links'
  ];
BEGIN
  FOREACH tbl IN ARRAY new_tables LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON public.%I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON public.%I USING (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid) WITH CHECK (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)',
      tbl
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO cd_app', tbl);
    EXECUTE format('GRANT SELECT ON public.%I TO cd_readonly_support', tbl);
  END LOOP;
END
$$;

