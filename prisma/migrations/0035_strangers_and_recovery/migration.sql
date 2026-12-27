-- 1. A lock that ran out starts the count again, as for operators. Before, one wrong password every
--    15 minutes kept a person out for good.
CREATE OR REPLACE FUNCTION platform.record_login_failure(p_email text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, platform AS $$
BEGIN
  UPDATE platform.login_identities SET
    failed_count = CASE WHEN locked_until < now() THEN 1 ELSE failed_count + 1 END,
    locked_until = CASE
      WHEN locked_until < now() THEN NULL
      WHEN failed_count + 1 >= 10 THEN now() + interval '15 minutes'
      ELSE locked_until END
  WHERE email_norm = lower(trim(p_email));
END;
$$;

-- 2. What the receiving mail server found out about the sender: 'fail' when the email is not from who it says.
ALTER TABLE public.messages ADD COLUMN sender_check text;

-- 3. How many AI calls one request has used is counted before each new one.
CREATE INDEX llm_calls_rfq ON public.llm_calls (tenant_id, rfq_id);
