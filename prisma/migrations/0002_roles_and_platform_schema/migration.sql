-- Migration 002: Roles and platform schema (§8.1, §8.3, §8.5)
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

CREATE SCHEMA IF NOT EXISTS platform AUTHORIZATION cd_platform_owner;
REVOKE ALL ON SCHEMA platform FROM PUBLIC;
GRANT USAGE ON SCHEMA platform TO cd_app;
GRANT USAGE ON SCHEMA public TO cd_app;
GRANT USAGE ON SCHEMA public TO cd_readonly_support;

