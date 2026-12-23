-- Idempotent role bootstrap for local & CI environments (§8.1)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cd_migrator') THEN
    CREATE ROLE cd_migrator WITH LOGIN PASSWORD 'cd_migrator_dev_password';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cd_platform_owner') THEN
    CREATE ROLE cd_platform_owner WITH NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cd_app') THEN
    CREATE ROLE cd_app WITH LOGIN PASSWORD 'cd_app_dev_password' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cd_readonly_support') THEN
    CREATE ROLE cd_readonly_support WITH NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
  END IF;
END
$$;

GRANT CREATE ON DATABASE cd_db TO cd_migrator;
GRANT USAGE, CREATE ON SCHEMA public TO cd_migrator;
GRANT cd_platform_owner TO cd_migrator;

