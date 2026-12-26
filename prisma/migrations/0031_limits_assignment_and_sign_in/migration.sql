-- Migration 031: limits and owners for exceptions, a check of the ERP connection, and sign-in with Google or Microsoft
-- (ADR-041, ADR-042)

-- 1. Only what a workspace changed is kept. Everything else follows the standard limits in the code.
ALTER TABLE public.tenant_settings ADD COLUMN exception_limits jsonb NOT NULL DEFAULT '{}';

-- 2. Whose job an exception is.
ALTER TABLE public.money_findings ADD COLUMN assigned_to uuid, ADD COLUMN assigned_at timestamptz;
CREATE INDEX money_findings_assigned ON public.money_findings (tenant_id, assigned_to, status) WHERE assigned_to IS NOT NULL;

-- 3. The last check of a connection: counts and totals to hold against the ERP's own reports. No names, no single prices.
ALTER TABLE public.erp_connections ADD COLUMN check_report jsonb;

-- 4. Accounts at Google or Microsoft that somebody signs in with. The provider's own id of the account decides, never its address.
CREATE TABLE platform.linked_sign_ins (
  provider   text NOT NULL CHECK (provider IN ('google', 'microsoft')),
  subject    text NOT NULL,
  user_id    uuid NOT NULL REFERENCES platform.login_identities (user_id) ON DELETE CASCADE,
  -- As the provider named it when it was connected, so that the person sees which account it is.
  email      text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subject),
  UNIQUE (user_id, provider)
);
ALTER TABLE platform.linked_sign_ins OWNER TO cd_platform_owner;
REVOKE ALL ON platform.linked_sign_ins FROM PUBLIC;

-- The address this person signs in with here. The rest is looked up as for a password.
CREATE FUNCTION platform.find_linked_sign_in(p_provider text, p_subject text)
RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT li.email_norm FROM platform.linked_sign_ins l JOIN platform.login_identities li USING (user_id)
  WHERE l.provider = p_provider AND l.subject = p_subject;
$$;

-- False when the account belongs to somebody else here, or this person has another one of the same provider.
CREATE FUNCTION platform.link_sign_in(p_user_id uuid, p_provider text, p_subject text, p_email text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  INSERT INTO platform.linked_sign_ins (provider, subject, user_id, email)
  VALUES (p_provider, p_subject, p_user_id, p_email)
  ON CONFLICT DO NOTHING;
  RETURN EXISTS (SELECT 1 FROM platform.linked_sign_ins WHERE provider = p_provider AND subject = p_subject AND user_id = p_user_id);
END;
$$;

-- False when it is the only way in that this person has.
CREATE FUNCTION platform.unlink_sign_in(p_user_id uuid, p_provider text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  -- One at a time, or two at once would each count on the other.
  PERFORM 1 FROM platform.login_identities WHERE user_id = p_user_id FOR UPDATE;
  DELETE FROM platform.linked_sign_ins l
  WHERE l.user_id = p_user_id AND l.provider = p_provider
    AND (EXISTS (SELECT 1 FROM platform.login_identities li WHERE li.user_id = p_user_id AND li.password_hash IS NOT NULL)
      OR EXISTS (SELECT 1 FROM platform.linked_sign_ins o WHERE o.user_id = p_user_id AND o.provider <> p_provider));
  RETURN FOUND;
END;
$$;

CREATE FUNCTION platform.list_linked_sign_ins(p_user_id uuid)
RETURNS TABLE (provider text, email text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT l.provider, l.email FROM platform.linked_sign_ins l WHERE l.user_id = p_user_id ORDER BY l.provider;
$$;

-- Uses an invitation up without a password, all or nothing. Fails on an account that somebody else here uses.
CREATE FUNCTION platform.join_with_sign_in(p_token_hash bytea, p_provider text, p_subject text, p_email text)
RETURNS TABLE (user_id uuid, tenant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
DECLARE
  v_user   uuid;
  v_tenant uuid;
BEGIN
  SELECT f.user_id, f.tenant_id INTO v_user, v_tenant FROM platform.find_password_link(p_token_hash) f;
  IF v_user IS NULL THEN
    RETURN;
  END IF;
  -- Of two people opening the same link at once, only one gets past this line.
  DELETE FROM platform.password_links pl WHERE pl.token_hash = p_token_hash;
  IF NOT FOUND THEN
    RETURN;
  END IF;
  INSERT INTO platform.linked_sign_ins (provider, subject, user_id, email) VALUES (p_provider, p_subject, v_user, p_email);
  RETURN QUERY SELECT v_user, v_tenant;
END;
$$;

-- 5. Whoever connected an account has joined, with or without a password.
DROP FUNCTION platform.list_sign_ins(uuid);
CREATE FUNCTION platform.list_sign_ins(p_tenant_id uuid)
RETURNS TABLE (user_id uuid, has_joined boolean, two_step boolean, link_expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT li.user_id,
         li.password_hash IS NOT NULL OR EXISTS (SELECT 1 FROM platform.linked_sign_ins l WHERE l.user_id = li.user_id),
         li.mfa_secret_enc IS NOT NULL,
         (SELECT max(pl.expires_at) FROM platform.password_links pl WHERE pl.user_id = li.user_id)
  FROM platform.login_identities li
  WHERE li.tenant_id = p_tenant_id;
$$;

CREATE OR REPLACE FUNCTION platform.withdraw_invitation(p_user_id uuid, p_tenant_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  DELETE FROM platform.login_identities li
  WHERE li.user_id = p_user_id AND li.tenant_id = p_tenant_id AND li.password_hash IS NULL
    AND NOT EXISTS (SELECT 1 FROM platform.linked_sign_ins l WHERE l.user_id = li.user_id);
  RETURN FOUND;
END;
$$;

ALTER FUNCTION platform.find_linked_sign_in(text, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.link_sign_in(uuid, text, text, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.unlink_sign_in(uuid, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.list_linked_sign_ins(uuid) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.join_with_sign_in(bytea, text, text, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.list_sign_ins(uuid) OWNER TO cd_platform_owner;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA platform FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  platform.find_linked_sign_in(text, text),
  platform.link_sign_in(uuid, text, text, text),
  platform.unlink_sign_in(uuid, text),
  platform.list_linked_sign_ins(uuid),
  platform.join_with_sign_in(bytea, text, text, text),
  platform.list_sign_ins(uuid)
TO cd_app;
