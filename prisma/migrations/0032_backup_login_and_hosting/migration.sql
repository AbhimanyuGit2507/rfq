-- A login for backups that is not a superuser. Row security applies to it, and a policy of its own shows it every row.
-- Every table with row security needs this policy: scripts/backup-db.sh refuses to run while one is without it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cd_backup') THEN
    CREATE ROLE cd_backup NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
EXCEPTION WHEN insufficient_privilege THEN
  RAISE EXCEPTION 'The role cd_backup is missing. Set ADMIN_DATABASE_URL and the passwords, so that scripts/create-db-roles.mjs makes it first.';
END
$$;

-- Mail to an intake address that belongs to nobody, or to a workspace that is switched off.
CREATE TABLE platform.unknown_mail (
  address_norm text PRIMARY KEY,
  count        int NOT NULL DEFAULT 1,
  first_at     timestamptz NOT NULL DEFAULT now(),
  last_at      timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE platform.unknown_mail OWNER TO cd_platform_owner;
REVOKE ALL ON platform.unknown_mail FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON platform.unknown_mail TO cd_app;

-- The app may end a sign-in and never delete one by hand. Only those that ended long ago go, all at once.
CREATE FUNCTION platform.forget_old_sessions(p_before timestamptz)
RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  DELETE FROM platform.sessions WHERE least(expires_at, revoked_at) < p_before AND p_before < now();
$$;
ALTER FUNCTION platform.forget_old_sessions(timestamptz) OWNER TO cd_platform_owner;
REVOKE ALL ON FUNCTION platform.forget_old_sessions(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.forget_old_sessions(timestamptz) TO cd_app;

GRANT USAGE ON SCHEMA public, platform TO cd_backup;
GRANT SELECT ON ALL TABLES IN SCHEMA public, platform TO cd_backup;
GRANT SELECT ON ALL SEQUENCES IN SCHEMA public, platform TO cd_backup;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, platform GRANT SELECT ON TABLES TO cd_backup;
ALTER DEFAULT PRIVILEGES IN SCHEMA public, platform GRANT SELECT ON SEQUENCES TO cd_backup;

DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relrowsecurity
  LOOP
    EXECUTE format('CREATE POLICY backup_reads ON public.%I FOR SELECT TO cd_backup USING (true)', t);
  END LOOP;
END
$$;
