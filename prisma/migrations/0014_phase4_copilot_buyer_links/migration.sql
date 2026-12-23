-- Migration 014: Phase 4 Copilot RAG, Guarded Actions, and Buyer Quote Links (§22, M16-M18)
CREATE TABLE public.tenant_documents (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  title       text NOT NULL,
  storage_key text,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.tenant_document_chunks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  document_id uuid NOT NULL,
  chunk_index int NOT NULL,
  content     text NOT NULL,
  embedding   vector(1024),
  FOREIGN KEY (tenant_id, document_id) REFERENCES public.tenant_documents (tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, document_id, chunk_index)
);

CREATE TABLE public.copilot_conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL,
  user_id    uuid NOT NULL,
  title      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.copilot_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid NOT NULL,
  conversation_id uuid NOT NULL,
  role            text NOT NULL CHECK (role IN ('user','assistant','tool')),
  content         text NOT NULL,
  tool_calls      jsonb,
  pending_action  jsonb,
  action_status   text CHECK (action_status IN ('pending','confirmed','cancelled')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES public.copilot_conversations (tenant_id, id),
  UNIQUE (tenant_id, id)
);

CREATE TABLE public.buyer_quote_links (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL,
  quotation_id uuid NOT NULL,
  version      int NOT NULL,
  token_hash   char(64) NOT NULL,
  expires_at   timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active','accepted','commented','expired')),
  buyer_name   text,
  buyer_note   text,
  responded_at timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, quotation_id) REFERENCES public.quotations (tenant_id, id),
  UNIQUE (tenant_id, token_hash),
  UNIQUE (tenant_id, id)
);

-- Platform lookup for public buyer quote links (non-RLS pre-tenant lookup, ADR-003)
CREATE TABLE platform.buyer_link_routes (
  token_hash char(64) PRIMARY KEY,
  tenant_id  uuid NOT NULL REFERENCES platform.tenants(id),
  link_id    uuid NOT NULL,
  expires_at timestamptz NOT NULL
);
ALTER TABLE platform.buyer_link_routes OWNER TO cd_platform_owner;
REVOKE ALL ON platform.buyer_link_routes FROM PUBLIC;

CREATE FUNCTION platform.resolve_buyer_link(p_token_hash char(64))
RETURNS TABLE (tenant_id uuid, link_id uuid, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
  SELECT blr.tenant_id, blr.link_id, blr.expires_at
  FROM platform.buyer_link_routes blr
  JOIN platform.tenants t ON t.id = blr.tenant_id AND t.status NOT IN ('suspended','deleting')
  WHERE blr.token_hash = p_token_hash AND blr.expires_at > now();
$$;

CREATE FUNCTION platform.register_buyer_link(p_token_hash char(64), p_tenant_id uuid, p_link_id uuid, p_expires_at timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  INSERT INTO platform.buyer_link_routes (token_hash, tenant_id, link_id, expires_at)
  VALUES (p_token_hash, p_tenant_id, p_link_id, p_expires_at);
END;
$$;

ALTER FUNCTION platform.resolve_buyer_link(char(64)) OWNER TO cd_platform_owner;
ALTER FUNCTION platform.register_buyer_link(char(64), uuid, uuid, timestamptz) OWNER TO cd_platform_owner;
GRANT EXECUTE ON FUNCTION platform.resolve_buyer_link(char(64)) TO cd_app;
GRANT EXECUTE ON FUNCTION platform.register_buyer_link(char(64), uuid, uuid, timestamptz) TO cd_app;

-- Add region_pack column to tenant_settings for Phase 4 Region Packs
ALTER TABLE public.tenant_settings ADD COLUMN IF NOT EXISTS region_pack text NOT NULL DEFAULT 'us';

