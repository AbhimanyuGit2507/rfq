import React, { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { DEFAULT_COST_STALE_DAYS, DEFAULT_MARGIN_FLOOR } from '@cd/contracts';
import { apiFetch, ApiError } from '../api/client';
import { MailInstructions } from '../components/MailInstructions';
import { More, PageHeader, SectionCard, useToast } from '../components/ui';
import { useAuth } from '../lib/auth';
import { usualSign } from '../lib/format';
import { useSetup } from '../lib/setup';
import { Basics } from './Basics';
import { CompanyDetails } from './CompanyDetails';
import { ErpSettingsSection } from './ErpSettings';
import { MailAddresses } from './MailAddresses';
import { QuotingDefaults } from './QuotingDefaults';
import { WorkspaceData } from './WorkspaceData';

const asPercent = (share: string) => String(Number((Number(share) * 100).toFixed(2)));

export function CompanyPage() {
  // Once the setup is done it has left the menu. Whoever wants to look at it again finds it here.
  const isSetUp = !useSetup().next && useAuth().can('admin:users');
  return (
    <>
      <PageHeader
        title="Company"
        subtitle="What buyers see on your quotes, and how requests are read."
        actions={
          isSetUp && (
            <Link to="/onboarding" className="btn">
              Open the setup steps
            </Link>
          )
        }
      />
      <div className="page space-y-5">
        <CompanyDetails />
        <Basics />
        <WorkspaceData />
      </div>
    </>
  );
}

export function QuotingPage() {
  return (
    <>
      <PageHeader title="Quoting" subtitle="What every new quote starts with, and when a manager has to approve it." />
      <div className="page grid items-start gap-5 md:grid-cols-2">
        <ApprovalRules />
        <QuotingDefaults />
      </div>
    </>
  );
}

export function EmailIntakePage() {
  return (
    <>
      <PageHeader title="Email" subtitle="Your mail server sends a copy of each buyer email here, and it becomes a request with its quote drafted. Your own mailbox keeps every email as before." />
      <div className="page space-y-5">
        <MailAddresses />
        <SectionCard title="How to send the copies">
          <MailInstructions />
        </SectionCard>
      </div>
    </>
  );
}

export function ErpPage() {
  return (
    <>
      <PageHeader title="ERP" subtitle="Connect QuickBooks Desktop or Odoo to read items, customers and prices, and to write quotes and orders. Without one, files do the same." />
      <div className="page space-y-5">
        <ErpSettingsSection />
      </div>
    </>
  );
}

function ApprovalRules() {
  const qc = useQueryClient();
  const { notify } = useToast();
  const [marginFloorDraft, setMarginFloorDraft] = useState('');
  const [approvalTotal, setApprovalTotal] = useState('');
  const [askNoCost, setAskNoCost] = useState(false);
  const [staleDays, setStaleDays] = useState('');
  const { data: thresholds } = useQuery({
    queryKey: ['thresholds'],
    queryFn: () => apiFetch<{ items: Array<{ id: string; key: string; scope: string; value: string }> }>('/v1/thresholds'),
  });
  useEffect(() => {
    if (!thresholds) return;
    const valueOf = (key: string) => thresholds.items.find((t) => t.scope === 'tenant' && t.key === key)?.value;
    setMarginFloorDraft(asPercent(valueOf('margin.floor') ?? DEFAULT_MARGIN_FLOOR));
    const total = valueOf('approval.total');
    setApprovalTotal(Number(total ?? 0) > 0 ? total! : '');
    setAskNoCost(valueOf('approval.no_cost') === 'true');
    setStaleDays(valueOf('cost.stale.days') ?? String(DEFAULT_COST_STALE_DAYS));
  }, [thresholds]);

  const saveThreshold = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/v1/thresholds', {
        method: 'PATCH',
        body: JSON.stringify({
          items: [
            { key: 'margin.floor', scope: 'tenant', scopeRef: '', value: String(Number((Number(marginFloorDraft) / 100).toFixed(4))) },
            { key: 'approval.total', scope: 'tenant', scopeRef: '', value: approvalTotal.trim() || '0' },
            { key: 'approval.no_cost', scope: 'tenant', scopeRef: '', value: String(askNoCost) },
            { key: 'cost.stale.days', scope: 'tenant', scopeRef: '', value: staleDays.trim() },
          ],
        }),
      });
      notify('success', 'Approval rules saved');
      void qc.invalidateQueries({ queryKey: ['thresholds'] });
      void qc.invalidateQueries({ queryKey: ['setup'] });
    } catch (err) {
      notify('error', err instanceof ApiError ? err.message : 'The rules were not saved. Try again.');
    }
  };

  return (
    <SectionCard id="approval" title="Approval rules" subtitle="A manager approves a quote that passes one of these limits. All others a rep sends alone.">
      <form onSubmit={saveThreshold} className="space-y-3">
        <div>
          <label className="label" htmlFor="margin-floor">
            Lowest margin on a line (%)
          </label>
          <input id="margin-floor" type="number" min="0" max="99" step="0.1" required value={marginFloorDraft} onChange={(e) => setMarginFloorDraft(e.target.value)} className="field" />
        </div>
        <div>
          <label className="label" htmlFor="approval-total">
            Highest quote total without approval ({usualSign()})
          </label>
          <input id="approval-total" type="number" min="0" step="0.01" placeholder="No limit" value={approvalTotal} onChange={(e) => setApprovalTotal(e.target.value)} className="field" />
        </div>
        <More>
          <div>
            <label className="label" htmlFor="stale-days">
              Warn when a cost is older than (days)
            </label>
            <input id="stale-days" type="number" min="1" step="1" required value={staleDays} onChange={(e) => setStaleDays(e.target.value)} className="field" />
          </div>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" checked={askNoCost} onChange={(e) => setAskNoCost(e.target.checked)} />
            <span>
              Also ask when an item’s cost is not known
              <span className="block text-xs text-slate-600">Without a cost, the margin on that line cannot be checked.</span>
            </span>
          </label>
        </More>
        <button type="submit" className="btn btn-primary">
          Save rules
        </button>
      </form>
    </SectionCard>
  );
}
