import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { apiFetch } from '../api/client';
import { useAuth } from './auth';

const NAMES: Record<string, string> = {
  'America/New_York': 'Eastern (New York)',
  'America/Chicago': 'Central (Chicago)',
  'America/Denver': 'Mountain (Denver)',
  'America/Phoenix': 'Arizona (Phoenix)',
  'America/Los_Angeles': 'Pacific (Los Angeles)',
  'America/Anchorage': 'Alaska (Anchorage)',
  'Pacific/Honolulu': 'Hawaii (Honolulu)',
  'America/Halifax': 'Atlantic (Halifax)',
  'America/Toronto': 'Eastern (Toronto)',
  'America/Winnipeg': 'Central (Winnipeg)',
  'America/Edmonton': 'Mountain (Edmonton)',
  'America/Vancouver': 'Pacific (Vancouver)',
  'America/St_Johns': 'Newfoundland (St. John’s)',
  'Europe/London': 'United Kingdom (London)',
};
export const ZONES = Object.entries(NAMES);

/** A new workspace starts with the time zone of the admin who opens it first. It is shown, and changed, under Settings. */
export function useOwnTimeZone(isNew: boolean) {
  const { session } = useAuth();
  const qc = useQueryClient();
  const workspace = session?.user.tenantId;
  useEffect(() => {
    const key = `time-zone-${workspace}`;
    if (!isNew || !workspace || localStorage.getItem(key)) return;
    localStorage.setItem(key, 'set');
    apiFetch('/v1/settings', { method: 'PATCH', body: JSON.stringify({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }) })
      .then(() => qc.invalidateQueries({ queryKey: ['settings'] }))
      .catch(() => localStorage.removeItem(key));
  }, [isNew, workspace, qc]);
}
