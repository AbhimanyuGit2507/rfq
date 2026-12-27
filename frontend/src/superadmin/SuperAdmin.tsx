import React, { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { ApiError, setCsrfToken } from '../api/client';
import { Logo } from '../components/HexMark';
import { call } from './data';
import { CustomersPage } from './CustomersPage';
import { CustomerPage } from './CustomerPage';
import { LogPage, PilotRequestsPage, SystemPage } from './OtherPages';
import { UpdatesPage } from './UpdatesPage';

interface Operator {
  id: string;
  name: string;
  email: string;
  csrfToken: string;
}

const LINKS = [
  ['/super-admin', 'Customers'],
  ['/super-admin/pilot-requests', 'Pilot requests'],
  ['/super-admin/updates', 'Updates'],
  ['/super-admin/system', 'System'],
  ['/super-admin/log', 'Log'],
] as const;

/** For whoever runs Counterdesk. It has its own sign-in and shares nothing with the sign-ins of customers. */
export function SuperAdmin() {
  const qc = useQueryClient();
  const onCustomer = useLocation().pathname.startsWith('/super-admin/customers/');
  const { data: me, isPending, isError, refetch } = useQuery<Operator | null>({
    queryKey: ['operator', 'me'],
    queryFn: async () => {
      try {
        const who = await call<Operator>('/me');
        setCsrfToken(who.csrfToken);
        return who;
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return null;
        throw err;
      }
    },
    retry: 1,
    // Notices when the sign-in has run out while the page stayed open.
    refetchInterval: 5 * 60_000,
  });
  const leave = useMutation({
    mutationFn: () => call('/logout', 'POST'),
    onSettled: () => {
      setCsrfToken('');
      qc.clear();
      void refetch();
    },
  });

  if (isPending) return null;
  if (isError)
    return (
      <main className="mx-auto max-w-md p-8 text-center">
        <h1 className="text-xl font-semibold">The server does not answer</h1>
        <button type="button" className="btn btn-primary mt-4" onClick={() => void refetch()}>
          Try again
        </button>
      </main>
    );
  if (!me)
    return (
      <SignIn
        onDone={(who) => {
          setCsrfToken(who.csrfToken);
          qc.setQueryData(['operator', 'me'], who);
        }}
      />
    );

  return (
    <div className="flex min-h-dvh flex-col bg-slate-50">
      <header className="rail bg-blue-950 text-white">
        <div className="flex flex-wrap items-center gap-x-8 gap-y-2 px-4 py-3 sm:px-8">
          <div className="flex items-center gap-2.5">
            <Logo reversed className="h-7 w-7" />
            <span className="wide font-semibold">Super admin</span>
          </div>
          <nav aria-label="Main" className="order-last -mx-2.5 flex w-full gap-1 overflow-x-auto md:order-none md:w-auto md:flex-1">
            {LINKS.map(([to, label]) => (
              <NavLink
                key={to}
                to={to}
                end={to === '/super-admin'}
                className={({ isActive }) =>
                  `shrink-0 rounded-lg px-2.5 py-1.5 -outline-offset-2 ${isActive || (onCustomer && to === '/super-admin') ? 'bg-blue-700 font-semibold text-white' : 'text-blue-100 hover:bg-blue-800 hover:text-white'}`
                }
              >
                {label}
              </NavLink>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-4 text-sm">
            <span className="text-blue-200">{me.name}</span>
            <button type="button" onClick={() => leave.mutate()} className="rounded font-medium text-white hover:underline">
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="flex-1">
        <Routes>
          <Route index element={<CustomersPage />} />
          <Route path="customers/:id" element={<CustomerPage />} />
          <Route path="pilot-requests" element={<PilotRequestsPage />} />
          <Route path="updates" element={<UpdatesPage />} />
          <Route path="system" element={<SystemPage />} />
          <Route path="log" element={<LogPage />} />
          <Route path="*" element={<Navigate to="/super-admin" replace />} />
        </Routes>
      </main>
    </div>
  );
}

function SignIn({ onDone }: { onDone: (who: Operator) => void }) {
  const [form, setForm] = useState({ email: '', password: '', code: '' });
  const signIn = useMutation({ mutationFn: () => call<Operator>('/login', 'POST', form), onSuccess: onDone, onError: () => setForm((f) => ({ ...f, code: '' })) });
  const field = (name: keyof typeof form) => ({ id: name, value: form[name], onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm({ ...form, [name]: e.target.value }), required: true });
  return (
    <main className="flex min-h-dvh items-center justify-center bg-blue-950 px-5 py-12">
      <div className="w-full max-w-sm rounded-xl bg-white p-7">
        <div className="mb-6 flex items-center gap-2.5">
          <Logo className="h-8 w-8" />
          <h1 className="text-lg font-semibold">Super admin</h1>
        </div>
        {signIn.isError && (
          <div role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
            {signIn.error instanceof ApiError ? signIn.error.message : 'Could not reach the server. Try again.'}
          </div>
        )}
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            signIn.mutate();
          }}
        >
          <div>
            <label className="label" htmlFor="email">
              Email
            </label>
            <input {...field('email')} type="email" autoComplete="username" className="field" />
          </div>
          <div>
            <label className="label" htmlFor="password">
              Password
            </label>
            <input {...field('password')} type="password" autoComplete="current-password" className="field" />
          </div>
          <div>
            <label className="label" htmlFor="code">
              Code from your authenticator app
            </label>
            <input {...field('code')} inputMode="numeric" pattern="\d{6}" title="Six digits" maxLength={6} autoComplete="one-time-code" className="field tabular-nums" />
          </div>
          <button type="submit" disabled={signIn.isPending} className="btn btn-primary w-full py-2.5 text-sm">
            {signIn.isPending ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <p className="mt-5 text-sm text-slate-600">
          For the people who run Counterdesk. Customers{' '}
          <a href="/login" className="link underline">
            sign in here
          </a>
          .
        </p>
      </div>
    </main>
  );
}
