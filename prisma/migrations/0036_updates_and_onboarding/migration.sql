-- Migration 036: product updates by email, addresses that cannot be written to, and what is left out of setup (ADR-045)

-- 1. Who asked for product updates. Only a confirmed address is ever written to.
CREATE TABLE platform.update_subscribers (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email_norm      text NOT NULL UNIQUE,
  status          text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'confirmed', 'left')),
  source          text NOT NULL CHECK (source IN ('website', 'pilot', 'account')),
  -- The words they agreed to, as they stood on the page that day.
  wording         text NOT NULL,
  asked_at        timestamptz NOT NULL DEFAULT now(),
  confirm_hash    bytea UNIQUE,
  confirm_sent_at timestamptz,
  confirmed_at    timestamptz,
  left_at         timestamptz,
  -- In every update we send. It can do nothing except end the updates.
  leave_key       uuid NOT NULL UNIQUE DEFAULT gen_random_uuid()
);

-- 2. The updates themselves, and who got which, so nobody gets one twice.
CREATE TABLE platform.updates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject     text NOT NULL,
  body        text NOT NULL,
  link_label  text,
  link_url    text,
  status      text NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'stopped')),
  stopped_why text,
  sent        int NOT NULL DEFAULT 0,
  failed      int NOT NULL DEFAULT 0,
  created_by  uuid REFERENCES platform.operators(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
-- Two of them at once would be a mistake, such as a second click.
CREATE UNIQUE INDEX updates_one_at_a_time ON platform.updates ((true)) WHERE status = 'sending';

CREATE TABLE platform.update_sends (
  update_id     uuid NOT NULL REFERENCES platform.updates(id) ON DELETE CASCADE,
  subscriber_id uuid NOT NULL REFERENCES platform.update_subscribers(id) ON DELETE CASCADE,
  at            timestamptz NOT NULL DEFAULT now(),
  -- False until the mail server has taken it. A row that stays false is not tried again: twice is worse than not at all.
  sent          boolean NOT NULL DEFAULT false,
  PRIMARY KEY (update_id, subscriber_id)
);
CREATE INDEX update_sends_subscriber_idx ON platform.update_sends (subscriber_id);

-- 3. Addresses that do not exist, and people who reported our mail as spam. Kept as a hash: we only ever ask about an address we have.
CREATE TABLE platform.email_blocks (
  email_hash bytea PRIMARY KEY,
  reason     text NOT NULL CHECK (reason IN ('bounced', 'complained')),
  at         timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE platform.update_subscribers OWNER TO cd_platform_owner;
ALTER TABLE platform.updates            OWNER TO cd_platform_owner;
ALTER TABLE platform.update_sends       OWNER TO cd_platform_owner;
ALTER TABLE platform.email_blocks       OWNER TO cd_platform_owner;
REVOKE ALL ON platform.update_subscribers, platform.updates, platform.update_sends, platform.email_blocks FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON platform.update_subscribers, platform.update_sends, platform.email_blocks TO cd_app;
GRANT SELECT, INSERT, UPDATE ON platform.updates TO cd_app;
GRANT SELECT ON platform.update_subscribers, platform.updates, platform.update_sends, platform.email_blocks TO cd_backup;

-- 4. Setup steps an admin left out, and how often we reminded them.
ALTER TABLE public.tenant_settings ADD COLUMN onboarding jsonb NOT NULL DEFAULT '{}';

-- 5. A deleted workspace takes along what its people asked for from inside it.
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
  DELETE FROM platform.update_subscribers u
    WHERE u.source = 'account'
      AND u.email_norm IN (SELECT li.email_norm FROM platform.login_identities li WHERE li.tenant_id = p_tenant_id);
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

-- A purchase order of which a file, or a part of one, could not be read.
ALTER TABLE public.order_differences DROP CONSTRAINT order_differences_kind_check;
ALTER TABLE public.order_differences ADD CONSTRAINT order_differences_kind_check
  CHECK (kind IN ('QTY_CHANGED','NEW_LINE','MISSING_LINE','PRICE_BELOW_QUOTE','PRICE_ABOVE_QUOTE','SHIP_TO_CHANGED','QUOTE_EXPIRED','DUPLICATE_PO',
    'NEWER_VERSION','QUOTE_NOT_THEIRS','ACCEPTED_ONLINE','FILE_NOT_READ'));

-- Mail for a paused workspace is kept for it, so the address has to be found while it is paused.
CREATE FUNCTION platform.find_intake(p_address text)
RETURNS TABLE (tenant_id uuid, mailbox_id uuid, paused boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT ir.tenant_id, ir.mailbox_id, t.status = 'suspended'
  FROM platform.intake_routes ir
  JOIN platform.tenants t ON t.id = ir.tenant_id AND t.status <> 'deleting'
  WHERE ir.address_norm = lower(trim(p_address)) AND ir.active;
$$;

-- Whether an address belongs to somebody, in a paused workspace too.
CREATE FUNCTION platform.email_taken(p_email text)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT EXISTS (SELECT 1 FROM platform.login_identities WHERE email_norm = lower(trim(p_email)));
$$;
ALTER FUNCTION platform.find_intake(text) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.email_taken(text) OWNER TO cd_platform_owner;
REVOKE ALL ON FUNCTION platform.find_intake(text), platform.email_taken(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION platform.find_intake(text), platform.email_taken(text) TO cd_app;
