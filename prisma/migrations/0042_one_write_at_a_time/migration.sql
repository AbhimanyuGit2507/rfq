-- Migration 042: an order stays as it is while it is written to the ERP, and one name for the lowest margin

-- Until when a write is under way. Runs out by itself when the server stopped in the middle of one.
ALTER TABLE public.erp_writeback_logs ADD COLUMN writing_until timestamptz;

-- An old version of the settings page saved the lowest margin under another name. Where both are there, margin.floor is the one in use.
-- One workspace after another, because the owner of the table is held to row level security too and sees no row without one.
DO $$
DECLARE
  t uuid;
BEGIN
  FOR t IN SELECT id FROM platform.tenants LOOP
    PERFORM set_config('app.tenant_id', t::text, true);
    UPDATE public.thresholds o SET key = 'margin.floor', updated_at = now()
      WHERE o.key = 'margin_floor' AND o.scope = 'tenant' AND o.scope_ref = ''
        AND NOT EXISTS (SELECT 1 FROM public.thresholds n WHERE n.tenant_id = o.tenant_id AND n.key = 'margin.floor' AND n.scope = 'tenant' AND n.scope_ref = '');
    DELETE FROM public.thresholds WHERE key = 'margin_floor';
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
