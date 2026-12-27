import React, { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { apiFetch, ApiError } from '../api/client';
import { PageHeader, SectionCard, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { useMail } from '../lib/mail';
import { AlertEmails, ConnectedAccounts, NameCard, PasswordCard, ProductUpdates } from './AccountCards';
import { TwoStepCard } from './TwoStepCard';

/** Where a person connects their own mailbox, and where Google or Microsoft sends them back to. */
export function EmailPage() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { notify } = useToast();
  const [params] = useSearchParams();
  const { data } = useMail();
  const canSend = useAuth().can('quote:send');
  const [busy, setBusy] = useState(false);
  const used = useRef(false);
  const code = params.get('code');
  const state = params.get('state');
  const refused = params.get('error');

  useEffect(() => {
    // The code works once, so it is spent once.
    if (used.current || (!code && !refused)) return;
    used.current = true;
    void (async () => {
      if (code && state) {
        try {
          await apiFetch('/v1/mail/callback', { method: 'POST', body: JSON.stringify({ code, state }) });
          notify('success', 'Your email is connected');
          await qc.invalidateQueries({ queryKey: ['mail'] });
        } catch (err) {
          notify('error', err instanceof ApiError ? err.message : 'Your email was not connected. Try again.');
        }
      } else {
        notify('error', 'Your email was not connected. Nothing has changed.');
      }
      navigate('/email', { replace: true });
    })();
  }, [code, state, refused, navigate, notify, qc]);

  const connect = async (provider: string) => {
    setBusy(true);
    try {
      const { url } = await apiFetch<{ url: string }>('/v1/mail/connect', { method: 'POST', body: JSON.stringify({ provider }) });
      window.location.assign(url);
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The sign-in could not be started. Try again.');
      setBusy(false);
    }
  };

  const disconnect = async () => {
    await apiFetch('/v1/mail', { method: 'DELETE' });
    notify('success', 'Email disconnected');
    void qc.invalidateQueries({ queryKey: ['mail'] });
  };

  const account = data?.account;
  const available = data?.providers.filter((p) => p.configured) ?? [];

  return (
    <div className="min-h-full">
      <PageHeader title="Your account" subtitle="Profile, sending mailbox and sign-in." />
      <div className="page space-y-4">
        <NameCard />
        {account && (
          <SectionCard title={account.status === 'connected' ? 'Connected' : 'Connect again'}>
            <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
              <span className="break-all">
                {account.address}
                {account.status === 'reconnect' && <span className="block text-red-700">The connection has ended. Sign in again.</span>}
              </span>
              <button type="button" className="btn" onClick={() => void disconnect()}>
                Disconnect
              </button>
            </div>
          </SectionCard>
        )}

        {canSend && data && available.length === 0 && (
          <p className="rounded-xl border border-slate-200 bg-white px-4 py-4 text-sm text-slate-700">
            Sending from your own email is not switched on for this server. Whoever runs it has to add a Google or Microsoft sign-in first. Until
            then, use “Copy the reply” on a quote.
          </p>
        )}

        {canSend && (!account || account.status === 'reconnect') && available.length > 0 && (
          <SectionCard title="Connect your mailbox" subtitle="This app can only send. It cannot read your mail.">
            <div className="flex flex-wrap gap-2">
              {available.map((p) => (
                <button key={p.id} type="button" className="btn btn-primary" disabled={busy} onClick={() => void connect(p.id)}>
                  Connect {p.label}
                </button>
              ))}
            </div>
          </SectionCard>
        )}

        <AlertEmails />
        <ProductUpdates />
        <TwoStepCard />
        <ConnectedAccounts />
        <PasswordCard />
      </div>
    </div>
  );
}
