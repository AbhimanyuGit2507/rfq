-- Migration 016: keep what each line's match was based on, and the ERP prices it was priced with (ADR-024, ADR-025).
-- Without these columns every edit recomputed the quote as if no conflict, scan source or live price had ever existed.
ALTER TABLE public.quote_lines
  ADD COLUMN match_decision text CHECK (match_decision IN ('matched','needs_choice','no_match')),
  ADD COLUMN match_reason   text,
  ADD COLUMN match_evidence jsonb,
  ADD COLUMN source_via     text CHECK (source_via IN ('table','free_text','scan'));

ALTER TABLE public.quote_versions
  ADD COLUMN live_snapshot jsonb;
