-- Which request an email became is looked up for every step of every email.
CREATE INDEX rfqs_message ON public.rfqs (tenant_id, message_id);
