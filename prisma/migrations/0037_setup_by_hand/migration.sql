-- Migration 037: a substitute is told apart from a correction, and follow-ups come when the company wants them

ALTER TABLE public.quote_lines DROP CONSTRAINT quote_lines_match_stage_check;
ALTER TABLE public.quote_lines ADD CONSTRAINT quote_lines_match_stage_check
  CHECK (match_stage IN ('EXACT','ALIAS_CUSTOMER','ALIAS_TENANT','RETRIEVAL','MANUAL','SUBSTITUTE'));

-- Business days after a quote was sent. None means that no follow-up is written.
ALTER TABLE public.tenant_settings ADD COLUMN followup_days int[] NOT NULL DEFAULT '{3,7,14}';
