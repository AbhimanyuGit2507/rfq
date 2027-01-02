import React, { createContext, useContext, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Permission, type PlanState, UserRole, hasPermission } from '@cd/contracts';
import { io } from 'socket.io-client';
import { useToast } from '../components/ui';
import { ApiError, apiFetch, setCsrfToken } from '../api/client';
import { setUsualCurrency } from './format';
import { signedOut } from './return-to';

export interface AuthMeResponse {
  productName: string;
  csrfToken: string;
  workspace: { name: string; deleteAfter: string | null };
  plan: { id: string; name: string; state: PlanState; endsAt: string | null; locksAt: string | null; unpaid: boolean };
  user: {
    id: string;
    tenantId: string;
    email: string;
    name: string;
    role: UserRole;
    permissions: Permission[];
    twoStep: boolean;
    /** The ways this person can sign in. */
    signIn: { password: boolean; accounts: Array<{ provider: 'google' | 'microsoft'; email: string }> };
    /** The workspace asks everyone for sign-in codes and this person has none yet. */
    mustAddTwoStep: boolean;
    emailAlerts: boolean;
    firstStepsHidden: boolean;
  };
  settings: {
    currency: string;
    timezone: string;
    verticalPack: string;
    quoteValidityDays: number;
    sendMode: string;
    branding: Record<string, string>;
  } | null;
}

interface AuthContextValue {
  session: AuthMeResponse | null;
  loading: boolean;
  /** The server could not say whether anyone is signed in. */
  unreachable: boolean;
  can: (perm: Permission) => boolean;
  /** Resolves once the session has been read again. */
  refetch: () => Promise<unknown>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue>({
  session: null,
  loading: true,
  unreachable: false,
  can: () => false,
  refetch: async () => {},
  logout: async () => {},
});

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const { notify } = useToast();
  const { data, isLoading, isError, isFetching, refetch } = useQuery<AuthMeResponse | null>({
    queryKey: ['auth', 'me'],
    queryFn: async () => {
      try {
        const res = await apiFetch<AuthMeResponse>('/v1/auth/me');
        setCsrfToken(res.csrfToken);
        setUsualCurrency(res.settings?.currency);
        return res;
      } catch (err) {
        // Only the server saying "not signed in" signs someone out. A busy or unreachable server does not.
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) return null;
        throw err;
      }
    },
    retry: 2,
  });

  useEffect(() => {
    if (!data?.user) return;
    const socket = io('/events', { withCredentials: true, transports: ['websocket', 'polling'] });
    const alerts = () => void qc.invalidateQueries({ queryKey: ['notifications'] });
    // Whatever happened while it was cut off was not told.
    socket.io.on('reconnect', () => {
      alerts();
      for (const queryKey of [['rfqs'], ['rfq'], ['quote']]) void qc.invalidateQueries({ queryKey });
    });
    socket.on('rfq.new', (payload: { id?: string }) => {
      alerts();
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
      if (payload?.id) void qc.invalidateQueries({ queryKey: ['rfq', payload.id] });
    });
    socket.on('followup.due', alerts);
    socket.on('buyer.replied', (payload: { id?: string }) => {
      alerts();
      notify('info', 'A buyer answered one of your quotes');
      if (payload?.id) void qc.invalidateQueries({ queryKey: ['quote', payload.id] });
    });
    socket.on('rfq.updated', (payload: { id?: string }) => {
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
      if (payload?.id) void qc.invalidateQueries({ queryKey: ['rfq', payload.id] });
    });
    socket.on('quote.updated', (payload: { id?: string }) => {
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
      if (payload?.id) void qc.invalidateQueries({ queryKey: ['quote', payload.id] });
    });
    socket.on('approval.requested', () => {
      alerts();
      void qc.invalidateQueries({ queryKey: ['rfqs'] });
    });
    return () => {
      socket.disconnect();
    };
  }, [data?.user, qc, notify]);

  const can = (perm: Permission) => {
    if (!data?.user) return false;
    return hasPermission(data.user.role, perm);
  };

  const logout = async () => {
    await apiFetch('/v1/auth/logout', { method: 'POST' });
    setCsrfToken('');
    signedOut();
    qc.setQueryData(['auth', 'me'], null);
  };

  return (
    <AuthContext.Provider value={{ session: data ?? null, loading: isLoading || (isError && isFetching && data === undefined), unreachable: isError && data === undefined, can, refetch, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}

