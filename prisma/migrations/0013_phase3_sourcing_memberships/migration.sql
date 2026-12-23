-- Migration 013: Phase 3 Source Desk, Multi-warehouse, and Platform Multi-Tenant Memberships / Partners (§8.3, §20)
CREATE TABLE public.vendor_requests (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL,
  quotation_id       uuid NOT NULL,
  version_id         uuid NOT NULL,
  vendor_id          uuid NOT NULL,
  status             text NOT NULL DEFAULT 'drafted' CHECK (status IN ('drafted','sent','replied','closed')),
  needed_by          date,
  external_thread_id text,
  email_subject      text,
  email_body         text,
  sent_at            timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, quotation_id) REFERENCES public.quotations (tenant_id, id),
  FOREIGN KEY (tenant_id, version_id) REFERENCES public.quote_versions (tenant_id, id),
  FOREIGN KEY (tenant_id, vendor_id) REFERENCES public.vendors (tenant_id, id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.vendor_request_lines (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL,
  vendor_request_id uuid NOT NULL,
  quote_line_id     uuid NOT NULL,
  line_ref          text NOT NULL,
  sku               text,
  description       text NOT NULL,
  qty               numeric(18,4) NOT NULL,
  uom               text NOT NULL,
  FOREIGN KEY (tenant_id, vendor_request_id) REFERENCES public.vendor_requests (tenant_id, id),
  FOREIGN KEY (tenant_id, quote_line_id) REFERENCES public.quote_lines (tenant_id, id),
  UNIQUE (tenant_id, line_ref),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.vendor_quotes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL,
  vendor_request_id uuid NOT NULL,
  vendor_id         uuid NOT NULL,
  message_id        uuid,
  valid_until       date,
  freight_amount    numeric(18,6),
  notes             text,
  received_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, vendor_request_id) REFERENCES public.vendor_requests (tenant_id, id),
  FOREIGN KEY (tenant_id, vendor_id) REFERENCES public.vendors (tenant_id, id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.vendor_quote_lines (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid NOT NULL,
  vendor_quote_id        uuid NOT NULL,
  vendor_request_line_id uuid NOT NULL,
  unit_price             numeric(18,6) NOT NULL,
  uom                    text NOT NULL,
  lead_time_days         int,
  moq                    numeric(18,4),
  selected               boolean NOT NULL DEFAULT false,
  FOREIGN KEY (tenant_id, vendor_quote_id) REFERENCES public.vendor_quotes (tenant_id, id),
  FOREIGN KEY (tenant_id, vendor_request_line_id) REFERENCES public.vendor_request_lines (tenant_id, id),
  UNIQUE (tenant_id, id)
);

-- Multi-tenant memberships & reseller partners in platform schema (§8.3, M14)
CREATE TABLE platform.memberships (
  user_id    uuid NOT NULL,
  tenant_id  uuid NOT NULL REFERENCES platform.tenants(id),
  role       text NOT NULL DEFAULT 'rep',
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tenant_id)
);

CREATE TABLE platform.reseller_partners (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL,
  slug       text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE platform.partner_tenants (
  partner_id       uuid NOT NULL REFERENCES platform.reseller_partners(id),
  tenant_id        uuid NOT NULL REFERENCES platform.tenants(id),
  consented_data   boolean NOT NULL DEFAULT false,
  PRIMARY KEY (partner_id, tenant_id)
);

ALTER TABLE platform.memberships       OWNER TO cd_platform_owner;
ALTER TABLE platform.reseller_partners OWNER TO cd_platform_owner;
ALTER TABLE platform.partner_tenants   OWNER TO cd_platform_owner;

REVOKE ALL ON platform.memberships, platform.reseller_partners, platform.partner_tenants FROM PUBLIC;

CREATE FUNCTION platform.list_user_memberships(p_user_id uuid)
RETURNS TABLE (tenant_id uuid, tenant_slug text, tenant_name text, role text, is_default boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT m.tenant_id, t.slug, t.name, m.role, m.is_default
  FROM platform.memberships m
  JOIN platform.tenants t ON t.id = m.tenant_id AND t.status NOT IN ('suspended','deleting')
  WHERE m.user_id = p_user_id
  ORDER BY m.is_default DESC, t.name ASC;
$$;

CREATE FUNCTION platform.add_membership(p_user_id uuid, p_tenant_id uuid, p_role text, p_default boolean)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  INSERT INTO platform.memberships (user_id, tenant_id, role, is_default)
  VALUES (p_user_id, p_tenant_id, p_role, p_default)
  ON CONFLICT (user_id, tenant_id) DO UPDATE SET role = EXCLUDED.role;
END;
$$;

CREATE FUNCTION platform.list_partner_tenants(p_partner_id uuid)
RETURNS TABLE (tenant_id uuid, slug text, name text, status text, plan text, consented_data boolean)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT t.id, t.slug, t.name, t.status, t.plan, pt.consented_data
  FROM platform.partner_tenants pt
  JOIN platform.tenants t ON t.id = pt.tenant_id
  WHERE pt.partner_id = p_partner_id
  ORDER BY t.name ASC;
$$;

ALTER FUNCTION platform.list_user_memberships(uuid) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.add_membership(uuid, uuid, text, boolean) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.list_partner_tenants(uuid) OWNER TO cd_platform_owner;
GRANT EXECUTE ON FUNCTION platform.list_user_memberships(uuid) TO cd_app;
GRANT EXECUTE ON FUNCTION platform.add_membership(uuid, uuid, text, boolean) TO cd_app;
GRANT EXECUTE ON FUNCTION platform.list_partner_tenants(uuid) TO cd_app;
GRANT SELECT ON platform.reseller_partners TO cd_app;

