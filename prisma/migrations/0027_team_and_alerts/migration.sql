-- Migration 027: a rep for each customer, alerts by email, and looking after a team (ADR-037)

-- 1. New requests from a customer go to their rep.
ALTER TABLE public.customers ADD COLUMN owner_user_id uuid;
ALTER TABLE public.customers ADD CONSTRAINT customers_owner_fk
  FOREIGN KEY (tenant_id, owner_user_id) REFERENCES public.users (tenant_id, id);
CREATE INDEX customers_owner_idx ON public.customers (tenant_id, owner_user_id) WHERE owner_user_id IS NOT NULL;

-- 2. An alert nobody has looked at is emailed once.
ALTER TABLE public.notifications ADD COLUMN emailed_at timestamptz;
CREATE INDEX notifications_to_email_idx ON public.notifications (tenant_id, created_at)
  WHERE read_at IS NULL AND emailed_at IS NULL;

-- 3. A workspace can ask everyone for sign-in codes.
ALTER TABLE public.tenant_settings ADD COLUMN require_two_step boolean NOT NULL DEFAULT false;

-- 4. How each person of a workspace signs in, for the admin who looks after them. Never the secrets themselves.
CREATE FUNCTION platform.list_sign_ins(p_tenant_id uuid)
RETURNS TABLE (user_id uuid, has_password boolean, two_step boolean, link_expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT li.user_id, li.password_hash IS NOT NULL, li.mfa_secret_enc IS NOT NULL, max(pl.expires_at)
  FROM platform.login_identities li
  LEFT JOIN platform.password_links pl ON pl.user_id = li.user_id
  WHERE li.tenant_id = p_tenant_id
  GROUP BY li.user_id, li.password_hash, li.mfa_secret_enc;
$$;

-- 5. Takes back an invitation. Only for someone who never chose a password: anyone else has a history.
CREATE FUNCTION platform.withdraw_invitation(p_user_id uuid, p_tenant_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  DELETE FROM platform.login_identities
  WHERE user_id = p_user_id AND tenant_id = p_tenant_id AND password_hash IS NULL;
  RETURN FOUND;
END;
$$;

-- 6. Blocking someone also ends what they have open, so allowing them again does not bring it back.
CREATE OR REPLACE FUNCTION platform.set_identity_disabled(p_user_id uuid, p_disabled boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  UPDATE platform.login_identities
  SET disabled_at = CASE WHEN p_disabled THEN now() ELSE NULL END
  WHERE user_id = p_user_id;
  IF p_disabled THEN
    UPDATE platform.sessions SET revoked_at = now() WHERE user_id = p_user_id AND revoked_at IS NULL;
    DELETE FROM platform.password_links WHERE user_id = p_user_id;
  END IF;
END;
$$;

ALTER FUNCTION platform.list_sign_ins(uuid) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.withdraw_invitation(uuid, uuid) OWNER TO cd_platform_owner;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA platform FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  platform.list_sign_ins(uuid),
  platform.withdraw_invitation(uuid, uuid)
TO cd_app;
