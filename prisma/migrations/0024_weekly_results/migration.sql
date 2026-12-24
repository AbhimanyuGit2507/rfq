-- A Monday email with last week's results, to managers and admins.
ALTER TABLE public.tenant_settings
  ADD COLUMN weekly_email boolean NOT NULL DEFAULT true,
  ADD COLUMN weekly_email_sent_on date;
