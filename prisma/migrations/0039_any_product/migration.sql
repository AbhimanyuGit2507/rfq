-- A new workspace reads any product. Those that exist keep the rules they were set up with.
ALTER TABLE public.tenant_settings ALTER COLUMN vertical_pack SET DEFAULT 'general';
