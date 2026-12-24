-- A CSV export is recorded like a write, so the same sale is not entered again from somewhere else.
ALTER TABLE public.erp_writeback_logs DROP CONSTRAINT erp_writeback_logs_status_check;
ALTER TABLE public.erp_writeback_logs ADD CONSTRAINT erp_writeback_logs_status_check
  CHECK (status IN ('PENDING', 'SUCCESS', 'FAILED', 'NEEDS_REVIEW', 'EXPORTED'));
