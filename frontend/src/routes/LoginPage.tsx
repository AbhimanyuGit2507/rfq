import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { CheckCircle2, FileSpreadsheet, KeyRound, ShieldCheck } from 'lucide-react';
import { apiFetch, ApiError, setCsrfToken } from '../api/client';
import { useAuth } from '../lib/auth';

const DEMO_USERS = [
  { label: 'Admin', email: 'admin@acme.test' },
  { label: 'Sales Rep', email: 'rep@acme.test' },
  { label: 'Manager', email: 'manager@acme.test' },
];

export function LoginPage() {
  const { refetch } = useAuth();
  const navigate = useNavigate();
  const [email, setEmail] = useState('admin@acme.test');
  const [password, setPassword] = useState('Counterdesk123!');
  const [pendingToken, setPendingToken] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiFetch<{ mfaRequired: boolean; pendingToken?: string; csrfToken?: string }>(
        '/v1/auth/login',
        { method: 'POST', body: JSON.stringify({ email, password }) },
      );
      if (res.mfaRequired && res.pendingToken) {
        setPendingToken(res.pendingToken);
      } else {
        if (res.csrfToken) setCsrfToken(res.csrfToken);
        refetch();
        navigate('/inbox');
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Sign-in failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleMfa = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingToken) return;
    setError(null);
    setSubmitting(true);
    try {
      const res = await apiFetch<{ csrfToken: string }>('/v1/auth/mfa', {
        method: 'POST',
        body: JSON.stringify({ pendingToken, code: mfaCode }),
      });
      setCsrfToken(res.csrfToken);
      refetch();
      navigate('/inbox');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Invalid code');
    } finally {
      setSubmitting(false);
    }
  };

  const startSso = async (provider: 'microsoft' | 'google') => {
    setError(null);
    try {
      const res = await apiFetch<{ authUrl: string }>(`/v1/auth/sso/${provider}`);
      window.location.href = res.authUrl;
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to start SSO');
    }
  };

  return (
    <div className="grid min-h-screen bg-[#0F172A] lg:grid-cols-2">
      <div className="hidden flex-col justify-between p-12 text-slate-200 lg:flex">
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-blue-600 text-white shadow">
            <FileSpreadsheet className="h-5 w-5" />
          </div>
          <div>
            <div className="text-sm font-semibold text-white">Counterdesk</div>
            <div className="text-[11px] uppercase tracking-wider text-slate-400">Industrial Distribution OS</div>
          </div>
        </div>

        <div className="max-w-md space-y-6">
          <h1 className="text-3xl font-semibold tracking-tight text-white leading-tight">
            Turn messy buyer RFQs into ERP-ready quotes in seconds.
          </h1>
          <p className="text-sm leading-relaxed text-slate-400">
            Side-by-side source parsing, deterministic unit &amp; spec matching, contract pricing, PO variance detection, and idempotent ERP write-backs.
          </p>
          <ul className="space-y-3 text-xs text-slate-300">
            <li className="flex items-center gap-2.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-400" />
              Exact Decimal.js math &amp; hard margin-floor guardrails
            </li>
            <li className="flex items-center gap-2.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-400" />
              Live QuickBooks, NetSuite, Odoo, Acumatica &amp; BC connectors
            </li>
            <li className="flex items-center gap-2.5">
              <CheckCircle2 className="h-4 w-4 text-emerald-400" />
              Full PostgreSQL forced row-level tenant isolation
            </li>
          </ul>
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-500">
          <ShieldCheck className="h-4 w-4 text-slate-400" />
          Cookie + CSRF hardened session · Audit-logged operations
        </div>
      </div>

      <div className="flex items-center justify-center bg-[#F8FAFC] p-6">
        <div className="w-full max-w-md rounded-2xl border border-slate-200/90 bg-white p-8 shadow-sm">
          <h2 className="text-lg font-semibold tracking-tight text-slate-900">Sign in to Counterdesk</h2>
          <p className="mt-1 text-xs text-slate-500">Access your distributor workspace</p>

          {error && (
            <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-700">
              {error}
            </div>
          )}

          {!pendingToken ? (
            <>
              <form onSubmit={handleLogin} className="mt-5 space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700" htmlFor="email">
                    Work Email
                  </label>
                  <input
                    id="email"
                    type="email"
                    required
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-600 focus:ring-2 focus:ring-blue-100 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700" htmlFor="password">
                    Password
                  </label>
                  <input
                    id="password"
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-600 focus:ring-2 focus:ring-blue-100 focus:outline-none"
                  />
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="w-full rounded-lg bg-blue-600 py-2.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:opacity-50"
                >
                  {submitting ? 'Signing in...' : 'Sign in'}
                </button>
              </form>

              <div className="my-5 flex items-center gap-3 text-[11px] text-slate-400">
                <div className="h-px flex-1 bg-slate-200" />
                <span>OR CONTINUE WITH</span>
                <div className="h-px flex-1 bg-slate-200" />
              </div>

              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => void startSso('microsoft')}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Microsoft 365
                </button>
                <button
                  type="button"
                  onClick={() => void startSso('google')}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                >
                  Google Workspace
                </button>
              </div>

              <div className="mt-6 rounded-xl border border-slate-100 bg-slate-50/80 p-3">
                <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                  <KeyRound className="h-3.5 w-3.5" /> Quick-fill demo credentials (Acme Fasteners)
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {DEMO_USERS.map((u) => (
                    <button
                      key={u.email}
                      type="button"
                      onClick={() => {
                        setEmail(u.email);
                        setPassword('Counterdesk123!');
                      }}
                      className={`rounded-md border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                        email === u.email
                          ? 'border-blue-300 bg-blue-50 text-blue-700'
                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-100'
                      }`}
                    >
                      {u.label}
                    </button>
                  ))}
                </div>
              </div>
            </>
          ) : (
            <form onSubmit={handleMfa} className="mt-5 space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-700" htmlFor="mfaCode">
                  Authenticator 6-digit code
                </label>
                <input
                  id="mfaCode"
                  type="text"
                  maxLength={6}
                  required
                  autoFocus
                  value={mfaCode}
                  onChange={(e) => setMfaCode(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2.5 text-center font-mono text-base tracking-widest focus:border-blue-600 focus:ring-2 focus:ring-blue-100 focus:outline-none"
                />
              </div>
              <button
                type="submit"
                disabled={submitting}
                className="w-full rounded-lg bg-blue-600 py-2.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
              >
                {submitting ? 'Verifying...' : 'Verify & Sign in'}
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}
