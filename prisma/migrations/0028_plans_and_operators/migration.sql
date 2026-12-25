-- Migration 028: plans that end, and the people who run Counterdesk itself (ADR-038)

-- 1. What a customer pays, and whether we let them read more than usual in a day.
ALTER TABLE public.billing_subscriptions
  ADD COLUMN monthly_price  numeric(10,2) CHECK (monthly_price >= 0),
  ADD COLUMN reading_factor int NOT NULL DEFAULT 1 CHECK (reading_factor BETWEEN 1 AND 20),
  -- Payment events can arrive out of order. An older one than this changes nothing.
  ADD COLUMN last_event_at  timestamptz,
  -- What a pilot had already read in the month it became a paid plan. The plan does not count it.
  ADD COLUMN units_before       int NOT NULL DEFAULT 0,
  ADD COLUMN units_before_month char(7);

-- 2. Operators: they see every workspace's state, so they are kept apart from the customers' sign-ins
--    and never have a sign-in without a code.
CREATE TABLE platform.operators (
  id             uuid PRIMARY KEY,
  email_norm     text NOT NULL UNIQUE,
  name           text NOT NULL,
  password_hash  text NOT NULL,
  mfa_secret_enc bytea NOT NULL,
  failed_count   int NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  disabled_at    timestamptz,
  last_login_at  timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE platform.operator_sessions (
  token_hash   bytea PRIMARY KEY,
  operator_id  uuid NOT NULL REFERENCES platform.operators(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL
);

-- What operators did. The app can add to it and read it, and change nothing.
CREATE TABLE platform.operator_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at          timestamptz NOT NULL DEFAULT now(),
  operator_id uuid REFERENCES platform.operators(id),
  action      text NOT NULL,
  tenant_id   uuid,
  detail      jsonb NOT NULL DEFAULT '{}',
  ip          inet
);
CREATE INDEX operator_events_tenant_idx ON platform.operator_events (tenant_id, id DESC);

-- 3. Pilot requests from the public site.
CREATE TABLE platform.pilot_requests (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now(),
  name       text NOT NULL,
  company    text NOT NULL,
  email      text NOT NULL,
  erp        text NOT NULL,
  note       text NOT NULL DEFAULT '',
  status     text NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'talking', 'customer', 'closed')),
  tenant_id  uuid REFERENCES platform.tenants(id)
);

ALTER TABLE platform.tenants ADD COLUMN operator_note text NOT NULL DEFAULT '';

ALTER TABLE platform.operators         OWNER TO cd_platform_owner;
ALTER TABLE platform.operator_sessions OWNER TO cd_platform_owner;
ALTER TABLE platform.operator_events   OWNER TO cd_platform_owner;
ALTER TABLE platform.pilot_requests    OWNER TO cd_platform_owner;
REVOKE ALL ON platform.operators, platform.operator_sessions, platform.operator_events, platform.pilot_requests FROM PUBLIC;
GRANT SELECT (id, email_norm, name, disabled_at, last_login_at) ON platform.operators TO cd_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON platform.operator_sessions TO cd_app;
GRANT SELECT, INSERT ON platform.operator_events TO cd_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON platform.pilot_requests TO cd_app;

-- 4. Signing in as an operator.
CREATE FUNCTION platform.lookup_operator(p_email text)
RETURNS TABLE (id uuid, name text, password_hash text, mfa_secret_enc bytea, locked boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT o.id, o.name, o.password_hash, o.mfa_secret_enc, coalesce(o.locked_until > now(), false)
  FROM platform.operators o
  WHERE o.email_norm = lower(trim(p_email)) AND o.disabled_at IS NULL;
$$;

-- Ten wrong codes after the right password lock the account for fifteen minutes. A lock that ran out starts the count again.
CREATE FUNCTION platform.record_operator_login(p_id uuid, p_ok boolean)
RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  UPDATE platform.operators SET
    last_login_at = CASE WHEN p_ok THEN now() ELSE last_login_at END,
    failed_count  = CASE WHEN p_ok THEN 0 WHEN locked_until < now() THEN 1 ELSE failed_count + 1 END,
    locked_until  = CASE
      WHEN p_ok OR locked_until < now() THEN NULL
      WHEN failed_count + 1 >= 10 THEN now() + interval '15 minutes'
      ELSE locked_until END
  WHERE id = p_id;
$$;

-- Adds an operator, or gives one a new password and code. Ends what they have open.
CREATE FUNCTION platform.save_operator(p_id uuid, p_email text, p_name text, p_password_hash text, p_mfa_secret_enc bytea)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
DECLARE
  v_id uuid;
BEGIN
  INSERT INTO platform.operators (id, email_norm, name, password_hash, mfa_secret_enc)
  VALUES (p_id, lower(trim(p_email)), p_name, p_password_hash, p_mfa_secret_enc)
  ON CONFLICT (email_norm) DO UPDATE
  SET name = EXCLUDED.name, password_hash = EXCLUDED.password_hash, mfa_secret_enc = EXCLUDED.mfa_secret_enc,
      failed_count = 0, locked_until = NULL, disabled_at = NULL
  RETURNING id INTO v_id;
  DELETE FROM platform.operator_sessions WHERE operator_id = v_id;
  RETURN v_id;
END;
$$;

CREATE FUNCTION platform.block_operator(p_email text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  DELETE FROM platform.operator_sessions s USING platform.operators o
  WHERE o.id = s.operator_id AND o.email_norm = lower(trim(p_email));
  UPDATE platform.operators SET disabled_at = now() WHERE email_norm = lower(trim(p_email)) AND disabled_at IS NULL;
  RETURN FOUND;
END;
$$;

-- 5. What an operator changes about a workspace. A workspace that is being deleted stays as it is.
CREATE FUNCTION platform.set_tenant_plan(p_tenant_id uuid, p_plan text)
RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  UPDATE platform.tenants
  SET plan = p_plan,
      status = CASE WHEN status IN ('suspended', 'deleting') THEN status WHEN p_plan = 'pilot' THEN 'pilot' ELSE 'active' END
  WHERE id = p_tenant_id;
$$;

CREATE FUNCTION platform.set_tenant_suspended(p_tenant_id uuid, p_suspended boolean)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  UPDATE platform.tenants
  SET status = CASE WHEN p_suspended THEN 'suspended' WHEN plan = 'pilot' THEN 'pilot' ELSE 'active' END
  WHERE id = p_tenant_id AND status <> 'deleting' AND (status = 'suspended') <> p_suspended;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  -- Letting them back in does not bring old sign-ins back.
  UPDATE platform.sessions SET revoked_at = now() WHERE tenant_id = p_tenant_id AND revoked_at IS NULL;
  RETURN true;
END;
$$;

CREATE FUNCTION platform.set_tenant_note(p_tenant_id uuid, p_note text)
RETURNS void
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  UPDATE platform.tenants SET operator_note = p_note WHERE id = p_tenant_id;
$$;

-- Ties a customer number of the payment provider to one workspace. False when another workspace has it.
CREATE FUNCTION platform.set_billing_customer(p_tenant_id uuid, p_customer text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  IF p_customer IS NOT NULL AND EXISTS (
    SELECT 1 FROM platform.external_routes WHERE provider = 'billing' AND external_key = p_customer AND tenant_id <> p_tenant_id
  ) THEN
    RETURN false;
  END IF;
  DELETE FROM platform.external_routes WHERE provider = 'billing' AND tenant_id = p_tenant_id;
  IF p_customer IS NOT NULL THEN
    INSERT INTO platform.external_routes (provider, external_key, tenant_id) VALUES ('billing', p_customer, p_tenant_id);
  END IF;
  RETURN true;
END;
$$;

-- Also finds a suspended workspace: it may just have paid.
CREATE FUNCTION platform.resolve_billing(p_customer text)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT er.tenant_id
  FROM platform.external_routes er
  JOIN platform.tenants t ON t.id = er.tenant_id AND t.status <> 'deleting'
  WHERE er.provider = 'billing' AND er.external_key = p_customer;
$$;

ALTER FUNCTION platform.lookup_operator(text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.record_operator_login(uuid, boolean) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.save_operator(uuid, text, text, text, bytea) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.block_operator(text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.set_tenant_plan(uuid, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.set_tenant_suspended(uuid, boolean) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.set_tenant_note(uuid, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.set_billing_customer(uuid, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.resolve_billing(text) OWNER TO cd_platform_owner;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA platform FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  platform.lookup_operator(text),
  platform.record_operator_login(uuid, boolean),
  platform.save_operator(uuid, text, text, text, bytea),
  platform.block_operator(text),
  platform.set_tenant_plan(uuid, text),
  platform.set_tenant_suspended(uuid, boolean),
  platform.set_tenant_note(uuid, text),
  platform.set_billing_customer(uuid, text),
  platform.resolve_billing(text)
TO cd_app;

-- 6. A request counts towards the plan once, however often it is read again.
ALTER TABLE public.rfqs ADD COLUMN counted_units int NOT NULL DEFAULT 0;

-- 7. A deleted workspace also takes along what its people wrote to us and what we noted about it.
CREATE OR REPLACE FUNCTION platform.finish_tenant_deletion(p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  IF NOT platform.is_being_deleted(p_tenant_id) THEN
    RAISE EXCEPTION 'Workspace % is not due for deletion', p_tenant_id;
  END IF;
  DELETE FROM platform.sessions s
    WHERE s.tenant_id = p_tenant_id
       OR s.user_id IN (SELECT li.user_id FROM platform.login_identities li WHERE li.tenant_id = p_tenant_id);
  DELETE FROM platform.memberships m
    WHERE m.tenant_id = p_tenant_id
       OR m.user_id IN (SELECT li.user_id FROM platform.login_identities li WHERE li.tenant_id = p_tenant_id);
  DELETE FROM platform.login_identities  WHERE tenant_id = p_tenant_id;
  DELETE FROM platform.intake_routes     WHERE tenant_id = p_tenant_id;
  DELETE FROM platform.external_routes   WHERE tenant_id = p_tenant_id;
  DELETE FROM platform.partner_tenants   WHERE tenant_id = p_tenant_id;
  DELETE FROM platform.buyer_link_routes WHERE tenant_id = p_tenant_id;
  DELETE FROM platform.pilot_requests    WHERE tenant_id = p_tenant_id;
  UPDATE platform.tenants
  SET slug = 'deleted-' || id::text, name = 'Deleted workspace', operator_note = '', deleted_at = now()
  WHERE id = p_tenant_id;
END;
$$;
