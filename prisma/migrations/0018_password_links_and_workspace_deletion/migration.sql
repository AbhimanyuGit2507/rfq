-- Migration 018: one-time links for setting a password, and deleting a workspace (§9.1, §23.6)

-- 1. Password links. Only the hash of a link is stored.
CREATE TABLE platform.password_links (
  token_hash bytea PRIMARY KEY,
  user_id    uuid NOT NULL REFERENCES platform.login_identities(user_id) ON DELETE CASCADE,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX password_links_user_idx ON platform.password_links (user_id);
ALTER TABLE platform.password_links OWNER TO cd_platform_owner;
REVOKE ALL ON platform.password_links FROM PUBLIC;

-- A new link replaces every older one. False when the person has no usable sign-in in this workspace.
CREATE FUNCTION platform.issue_password_link(p_token_hash bytea, p_user_id uuid, p_tenant_id uuid, p_created_by uuid, p_expires_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  PERFORM 1 FROM platform.login_identities
  WHERE user_id = p_user_id AND tenant_id = p_tenant_id AND disabled_at IS NULL
  FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;
  DELETE FROM platform.password_links WHERE user_id = p_user_id;
  INSERT INTO platform.password_links (token_hash, user_id, created_by, expires_at)
  VALUES (p_token_hash, p_user_id, p_created_by, p_expires_at);
  RETURN true;
END;
$$;

CREATE FUNCTION platform.find_password_link(p_token_hash bytea)
RETURNS TABLE (user_id uuid, tenant_id uuid, email text, tenant_name text)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT li.user_id, li.tenant_id, li.email_norm, t.name
  FROM platform.password_links pl
  JOIN platform.login_identities li ON li.user_id = pl.user_id AND li.disabled_at IS NULL
  JOIN platform.tenants t ON t.id = li.tenant_id AND t.status NOT IN ('suspended', 'deleting')
  WHERE pl.token_hash = p_token_hash AND pl.expires_at > now();
$$;

-- Uses the link up, saves the password and ends every open session, all or nothing.
CREATE FUNCTION platform.use_password_link(p_token_hash bytea, p_password_hash text)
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
  UPDATE platform.login_identities li
  SET password_hash = p_password_hash, failed_count = 0, locked_until = NULL
  WHERE li.user_id = v_user;
  UPDATE platform.sessions s SET revoked_at = now() WHERE s.user_id = v_user AND s.revoked_at IS NULL;
  RETURN QUERY SELECT v_user, v_tenant;
END;
$$;

-- 2. Deleting a workspace: requested, a waiting time in which it can be called off, then removed for good.
ALTER TABLE platform.tenants
  ADD COLUMN deletion_requested_by uuid,
  ADD COLUMN deletion_requested_at timestamptz,
  ADD COLUMN delete_after          timestamptz,
  ADD COLUMN deleted_at            timestamptz;

CREATE FUNCTION platform.schedule_tenant_deletion(p_tenant_id uuid, p_user_id uuid, p_delete_after timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  IF p_delete_after < now() + interval '1 day' THEN
    RAISE EXCEPTION 'A workspace cannot be deleted without a waiting time';
  END IF;
  UPDATE platform.tenants
  SET deletion_requested_by = p_user_id, deletion_requested_at = now(), delete_after = p_delete_after
  WHERE id = p_tenant_id AND delete_after IS NULL AND status <> 'deleting';
  RETURN FOUND;
END;
$$;

CREATE FUNCTION platform.cancel_tenant_deletion(p_tenant_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  UPDATE platform.tenants
  SET deletion_requested_by = NULL, deletion_requested_at = NULL, delete_after = NULL
  WHERE id = p_tenant_id AND delete_after IS NOT NULL AND status <> 'deleting';
  RETURN FOUND;
END;
$$;

-- Called every hour. Lists the workspaces an earlier call closed, then closes those whose waiting time
-- is over. The time between lets running work finish, so nothing is written behind the deletion.
CREATE FUNCTION platform.advance_tenant_deletions()
RETURNS SETOF uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  RETURN QUERY
    SELECT t.id FROM platform.tenants t
    WHERE t.status = 'deleting' AND t.deleted_at IS NULL AND t.delete_after <= now() - interval '1 hour';
  UPDATE platform.tenants SET status = 'deleting' WHERE delete_after <= now() AND status <> 'deleting';
  UPDATE platform.sessions s SET revoked_at = now()
  FROM platform.tenants t
  WHERE t.id = s.tenant_id AND t.status = 'deleting' AND s.revoked_at IS NULL;
END;
$$;

CREATE FUNCTION platform.is_being_deleted(p_tenant_id uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT EXISTS (
    SELECT 1 FROM platform.tenants t
    WHERE t.id = p_tenant_id AND t.status = 'deleting' AND t.deleted_at IS NULL
      AND t.delete_after <= now() - interval '1 hour'
  );
$$;

-- Removes what the platform schema holds. The tenant row stays, without its name, as the record of the deletion.
CREATE FUNCTION platform.finish_tenant_deletion(p_tenant_id uuid)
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
  UPDATE platform.tenants
  SET slug = 'deleted-' || id::text, name = 'Deleted workspace', deleted_at = now()
  WHERE id = p_tenant_id;
END;
$$;

ALTER FUNCTION platform.issue_password_link(bytea, uuid, uuid, uuid, timestamptz) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.find_password_link(bytea) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.use_password_link(bytea, text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.schedule_tenant_deletion(uuid, uuid, timestamptz) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.cancel_tenant_deletion(uuid) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.advance_tenant_deletions() OWNER TO cd_platform_owner;
ALTER FUNCTION platform.is_being_deleted(uuid) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.finish_tenant_deletion(uuid) OWNER TO cd_platform_owner;

-- 3. Rows of the workspace itself. A sent quote cannot be deleted, except together with its workspace.
CREATE OR REPLACE FUNCTION public.enforce_frozen_quote_version()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.frozen_at IS NOT NULL AND NOT platform.is_being_deleted(OLD.tenant_id) THEN
      RAISE EXCEPTION 'Cannot delete frozen quote version %', OLD.id;
    END IF;
    RETURN OLD;
  END IF;

  IF OLD.frozen_at IS NOT NULL THEN
    IF NEW.quotation_id IS DISTINCT FROM OLD.quotation_id
       OR NEW.version IS DISTINCT FROM OLD.version
       OR NEW.row_version IS DISTINCT FROM OLD.row_version
       OR NEW.header IS DISTINCT FROM OLD.header
       OR NEW.freight IS DISTINCT FROM OLD.freight
       OR NEW.subtotal IS DISTINCT FROM OLD.subtotal
       OR NEW.freight_amount IS DISTINCT FROM OLD.freight_amount
       OR NEW.total IS DISTINCT FROM OLD.total
       OR NEW.blended_margin IS DISTINCT FROM OLD.blended_margin
       OR NEW.prices_live IS DISTINCT FROM OLD.prices_live
       OR NEW.live_snapshot_at IS DISTINCT FROM OLD.live_snapshot_at
       OR NEW.frozen_at IS DISTINCT FROM OLD.frozen_at
       OR NEW.submitted_by IS DISTINCT FROM OLD.submitted_by THEN
      RAISE EXCEPTION 'Quote version % is frozen and cannot be edited', OLD.id;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_frozen_quote_lines()
RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_frozen timestamptz;
  v_vid uuid;
BEGIN
  v_vid := COALESCE(NEW.version_id, OLD.version_id);
  SELECT frozen_at INTO v_frozen FROM public.quote_versions WHERE id = v_vid;
  IF v_frozen IS NOT NULL AND NOT (TG_OP = 'DELETE' AND platform.is_being_deleted(OLD.tenant_id)) THEN
    RAISE EXCEPTION 'Quote version % is frozen; lines are immutable', v_vid;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

-- Owned by the role that owns the tables, because the app itself may not delete audit events.
-- It goes over every tenant table, so a table added later is included. Order follows from the
-- foreign keys: a table that is still referenced is tried again after the others.
CREATE FUNCTION public.delete_tenant_rows(p_tenant_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, public AS $$
DECLARE
  v_todo text[];
  v_left text[];
  v_tbl  text;
BEGIN
  IF NOT platform.is_being_deleted(p_tenant_id) THEN
    RAISE EXCEPTION 'Workspace % is not due for deletion', p_tenant_id;
  END IF;
  PERFORM set_config('app.tenant_id', p_tenant_id::text, true);
  SELECT array_agg(c.relname::text ORDER BY c.relname) INTO v_todo
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
  JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
  WHERE c.relkind IN ('r', 'p');

  WHILE coalesce(array_length(v_todo, 1), 0) > 0 LOOP
    v_left := ARRAY[]::text[];
    FOREACH v_tbl IN ARRAY v_todo LOOP
      BEGIN
        EXECUTE format('DELETE FROM public.%I WHERE tenant_id = $1', v_tbl) USING p_tenant_id;
      EXCEPTION WHEN foreign_key_violation THEN
        v_left := v_left || v_tbl;
      END;
    END LOOP;
    IF array_length(v_left, 1) = array_length(v_todo, 1) THEN
      RAISE EXCEPTION 'These tables reference each other and could not be emptied: %', v_left;
    END IF;
    v_todo := v_left;
  END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_tenant_rows(uuid) FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA platform FROM PUBLIC;
GRANT EXECUTE ON FUNCTION
  platform.issue_password_link(bytea, uuid, uuid, uuid, timestamptz),
  platform.find_password_link(bytea),
  platform.use_password_link(bytea, text),
  platform.schedule_tenant_deletion(uuid, uuid, timestamptz),
  platform.cancel_tenant_deletion(uuid),
  platform.advance_tenant_deletions(),
  platform.is_being_deleted(uuid),
  platform.finish_tenant_deletion(uuid),
  public.delete_tenant_rows(uuid)
TO cd_app;
