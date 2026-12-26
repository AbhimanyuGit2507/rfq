-- Migration 030: the assistant answers in the background and proposes changes a person confirms (ADR-040)

ALTER TABLE public.copilot_messages ADD COLUMN status text NOT NULL DEFAULT 'done' CHECK (status IN ('working', 'done', 'failed'));
CREATE INDEX copilot_messages_conversation ON public.copilot_messages (tenant_id, conversation_id, created_at);
-- Never used: a proposed change is a row of its own now.
ALTER TABLE public.copilot_messages DROP COLUMN pending_action, DROP COLUMN action_status;
ALTER TABLE public.copilot_messages DROP CONSTRAINT copilot_messages_tenant_id_conversation_id_fkey;
ALTER TABLE public.copilot_messages ADD CONSTRAINT copilot_messages_tenant_id_conversation_id_fkey
  FOREIGN KEY (tenant_id, conversation_id) REFERENCES public.copilot_conversations (tenant_id, id) ON DELETE CASCADE;

CREATE TABLE public.assistant_actions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  message_id  uuid NOT NULL,
  -- Whom the change was proposed to. Nobody else can confirm it.
  user_id     uuid NOT NULL,
  kind        text NOT NULL,
  params      jsonb NOT NULL,
  -- What the person was shown: a title and each value before and after.
  preview     jsonb NOT NULL,
  status      text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'done', 'dismissed', 'undone')),
  undo        jsonb,
  created_at  timestamptz NOT NULL DEFAULT now(),
  settled_at  timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, message_id) REFERENCES public.copilot_messages (tenant_id, id) ON DELETE CASCADE
);
CREATE INDEX assistant_actions_message ON public.assistant_actions (tenant_id, message_id);

ALTER TABLE public.assistant_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.assistant_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON public.assistant_actions
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.assistant_actions TO cd_app;
GRANT SELECT ON public.assistant_actions TO cd_readonly_support;
