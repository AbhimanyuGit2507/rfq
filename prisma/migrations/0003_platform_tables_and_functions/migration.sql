-- Migration 003: Platform tables & SECURITY DEFINER functions (corrected ADR-003, §8.3)
CREATE TABLE platform.tenants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug        text NOT NULL UNIQUE,
  name        text NOT NULL,
  status      text NOT NULL CHECK (status IN ('trial','pilot','active','suspended','deleting')),
  plan        text NOT NULL DEFAULT 'pilot',
  region_pack text NOT NULL DEFAULT 'us',
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE platform.login_identities (
  user_id        uuid PRIMARY KEY,
  tenant_id      uuid NOT NULL REFERENCES platform.tenants(id),
  email_norm     text NOT NULL UNIQUE,
  password_hash  text,
  mfa_secret_enc bytea,
  disabled_at    timestamptz,
  failed_count   int NOT NULL DEFAULT 0,
  locked_until   timestamptz
);

CREATE TABLE platform.sessions (
  token_hash   bytea PRIMARY KEY,
  user_id      uuid NOT NULL,
  tenant_id    uuid NOT NULL REFERENCES platform.tenants(id),
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  ip           inet,
  user_agent   text
);
CREATE INDEX platform_sessions_tenant_idx ON platform.sessions (tenant_id, expires_at);

CREATE TABLE platform.intake_routes (
  address_norm text PRIMARY KEY,
  tenant_id    uuid NOT NULL REFERENCES platform.tenants(id),
  mailbox_id   uuid NOT NULL,
  active       boolean NOT NULL DEFAULT true
);

CREATE TABLE platform.external_routes (
  provider     text NOT NULL,
  external_key text NOT NULL,
  tenant_id    uuid NOT NULL REFERENCES platform.tenants(id),
  PRIMARY KEY (provider, external_key)
);

ALTER TABLE platform.tenants          OWNER TO cd_platform_owner;
ALTER TABLE platform.login_identities OWNER TO cd_platform_owner;
ALTER TABLE platform.sessions         OWNER TO cd_platform_owner;
ALTER TABLE platform.intake_routes    OWNER TO cd_platform_owner;
ALTER TABLE platform.external_routes  OWNER TO cd_platform_owner;

REVOKE ALL ON ALL TABLES IN SCHEMA platform FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON platform.sessions TO cd_app;
GRANT SELECT ON platform.tenants TO cd_app;

CREATE FUNCTION platform.lookup_login(p_email text)
RETURNS TABLE (
  user_id uuid,
  tenant_id uuid,
  password_hash text,
  mfa_enabled boolean,
  mfa_secret_enc bytea,
  disabled boolean,
  locked_until timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT li.user_id, li.tenant_id, li.password_hash,
         li.mfa_secret_enc IS NOT NULL, li.mfa_secret_enc,
         li.disabled_at IS NOT NULL, li.locked_until
  FROM platform.login_identities li
  JOIN platform.tenants t ON t.id = li.tenant_id AND t.status <> 'suspended' AND t.status <> 'deleting'
  WHERE li.email_norm = lower(trim(p_email));
$$;

CREATE FUNCTION platform.resolve_intake(p_address text)
RETURNS TABLE (tenant_id uuid, mailbox_id uuid)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT ir.tenant_id, ir.mailbox_id
  FROM platform.intake_routes ir
  JOIN platform.tenants t ON t.id = ir.tenant_id AND t.status <> 'suspended' AND t.status <> 'deleting'
  WHERE ir.address_norm = lower(trim(p_address)) AND ir.active;
$$;

CREATE FUNCTION platform.resolve_external(p_provider text, p_key text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT er.tenant_id
  FROM platform.external_routes er
  JOIN platform.tenants t ON t.id = er.tenant_id AND t.status <> 'suspended' AND t.status <> 'deleting'
  WHERE er.provider = p_provider AND er.external_key = p_key;
$$;

CREATE FUNCTION platform.create_tenant(p_id uuid, p_slug text, p_name text, p_status text, p_plan text, p_region_pack text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  INSERT INTO platform.tenants (id, slug, name, status, plan, region_pack)
  VALUES (p_id, lower(trim(p_slug)), p_name, p_status, p_plan, p_region_pack);
  RETURN p_id;
END;
$$;

CREATE FUNCTION platform.create_identity(p_user_id uuid, p_tenant_id uuid, p_email text, p_password_hash text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  INSERT INTO platform.login_identities (user_id, tenant_id, email_norm, password_hash)
  VALUES (p_user_id, p_tenant_id, lower(trim(p_email)), p_password_hash);
END;
$$;

CREATE FUNCTION platform.record_login_failure(p_email text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  UPDATE platform.login_identities
  SET failed_count = failed_count + 1,
      locked_until = CASE WHEN failed_count + 1 >= 10 THEN now() + interval '15 minutes' ELSE locked_until END
  WHERE email_norm = lower(trim(p_email));
END;
$$;

CREATE FUNCTION platform.reset_login_failures(p_user_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  UPDATE platform.login_identities
  SET failed_count = 0, locked_until = NULL
  WHERE user_id = p_user_id;
END;
$$;

CREATE FUNCTION platform.set_password(p_user_id uuid, p_password_hash text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  UPDATE platform.login_identities
  SET password_hash = p_password_hash, failed_count = 0, locked_until = NULL
  WHERE user_id = p_user_id;
END;
$$;

CREATE FUNCTION platform.set_mfa_secret(p_user_id uuid, p_mfa_secret_enc bytea)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  UPDATE platform.login_identities
  SET mfa_secret_enc = p_mfa_secret_enc
  WHERE user_id = p_user_id;
END;
$$;

CREATE FUNCTION platform.set_identity_disabled(p_user_id uuid, p_disabled boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  UPDATE platform.login_identities
  SET disabled_at = CASE WHEN p_disabled THEN now() ELSE NULL END
  WHERE user_id = p_user_id;
END;
$$;

CREATE FUNCTION platform.register_intake_route(p_address text, p_tenant_id uuid, p_mailbox_id uuid, p_active boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  INSERT INTO platform.intake_routes (address_norm, tenant_id, mailbox_id, active)
  VALUES (lower(trim(p_address)), p_tenant_id, p_mailbox_id, p_active)
  ON CONFLICT (address_norm) DO UPDATE
  SET active = EXCLUDED.active
  WHERE platform.intake_routes.tenant_id = p_tenant_id;
END;
$$;

CREATE FUNCTION platform.register_external_route(p_provider text, p_key text, p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  INSERT INTO platform.external_routes (provider, external_key, tenant_id)
  VALUES (p_provider, p_key, p_tenant_id)
  ON CONFLICT (provider, external_key) DO NOTHING;
END;
$$;

ALTER FUNCTION platform.lookup_login(text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.resolve_intake(text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.resolve_external(text, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.create_tenant(uuid, text, text, text, text, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.create_identity(uuid, uuid, text, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.record_login_failure(text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.reset_login_failures(uuid) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.set_password(uuid, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.set_mfa_secret(uuid, bytea) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.set_identity_disabled(uuid, boolean) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.register_intake_route(text, uuid, uuid, boolean) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.register_external_route(text, text, uuid) OWNER TO cd_platform_owner;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA platform FROM PUBLIC;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA platform TO cd_app;

