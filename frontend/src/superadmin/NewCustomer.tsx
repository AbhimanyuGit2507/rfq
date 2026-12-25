import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { PLANS, PLAN_IDS, type PlanId } from '@cd/contracts';
import { Modal } from '../components/Modal';
import { formatDateTime } from '../lib/format';
import { type PilotRequest, call } from './data';
import { Field, useAct } from './parts';

interface Made {
  id: string;
  intakeAddress: string;
  emailed: boolean;
  passwordLink?: string;
  linkExpiresAt?: string;
}
const ZONES = ['America/New_York', 'America/Chicago', 'America/Denver', 'America/Phoenix', 'America/Los_Angeles', 'America/Toronto', 'Europe/London'];

/** Opens a workspace. The first admin gets an invitation and does the rest on the setup page. */
export function NewCustomer({ open, onClose, from }: { open: boolean; onClose: () => void; from?: PilotRequest }) {
  const [made, setMade] = useState<Made | null>(null);
  const close = () => {
    setMade(null);
    onClose();
  };
  return (
    <Modal open={open} onClose={close} title={made ? 'The workspace is ready' : 'Add a customer'} maxWidthClass="max-w-xl">
      {!open ? null : made ? <Ready made={made} onClose={close} /> : <Form from={from} onMade={setMade} onClose={close} />}
    </Modal>
  );
}

function Form({ from, onMade, onClose }: { from?: PilotRequest; onMade: (m: Made) => void; onClose: () => void }) {
  const [form, setForm] = useState({
    name: from?.company ?? '',
    adminName: from?.name ?? '',
    adminEmail: from?.email ?? '',
    buyerAddress: '',
    plan: 'pilot' as PlanId,
    pack: 'fasteners',
    timezone: 'America/New_York',
  });
  const create = useAct(() => call<Made>('/workspaces', 'POST', { ...form, ...(from ? { pilotRequestId: from.id } : {}) }), 'Customer added', onMade);
  const set = (name: keyof typeof form) => ({
    value: form[name],
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setForm({ ...form, [name]: e.target.value }),
    className: 'field',
  });
  return (
    <form
      className="space-y-4 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate();
      }}
    >
      <Field label="Company">
        <input {...set('name')} required maxLength={150} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Name of the first admin">
          <input {...set('adminName')} required maxLength={150} />
        </Field>
        <Field label="Their email" hint="The invitation goes here.">
          <input {...set('adminEmail')} type="email" required />
        </Field>
      </div>
      <Field label="Address their buyers write to" hint="They redirect it to the address you get next.">
        <input {...set('buyerAddress')} type="email" required placeholder="quotes@company.com" />
      </Field>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Plan">
          <select {...set('plan')}>
            {PLAN_IDS.map((id) => (
              <option key={id} value={id}>
                {PLANS[id].name}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Products">
          <select {...set('pack')}>
            <option value="fasteners">Fasteners</option>
            <option value="pvf">Pipe, valves, fittings</option>
            <option value="electrical">Electrical and wire</option>
          </select>
        </Field>
        <Field label="Time zone">
          <select {...set('timezone')}>
            {ZONES.map((z) => (
              <option key={z} value={z}>
                {z.split('/')[1]!.replace('_', ' ')}
              </option>
            ))}
          </select>
        </Field>
      </div>
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="btn btn-primary" disabled={create.isPending}>
          {create.isPending ? 'Adding…' : 'Add and invite'}
        </button>
      </div>
    </form>
  );
}

function Ready({ made, onClose }: { made: Made; onClose: () => void }) {
  return (
    <div className="space-y-4 text-sm">
      <Field label="Buyers’ mail has to be redirected to">
        <input readOnly value={made.intakeAddress} onFocus={(e) => e.target.select()} className="field" />
      </Field>
      {made.emailed ? (
        <p>The invitation is on its way. The rest is on their setup page.</p>
      ) : !made.passwordLink ? (
        <p>The invitation could not be sent by email. Open the customer and choose Help sign in to send it again.</p>
      ) : (
        <Field label="This server sends no email. Pass this link to the admin yourself" hint={`It works once, until ${formatDateTime(made.linkExpiresAt!)}, and is not shown again.`}>
          <input readOnly value={made.passwordLink} onFocus={(e) => e.target.select()} className="field text-xs" />
        </Field>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={onClose}>
          Close
        </button>
        <Link to={`/super-admin/customers/${made.id}`} className="btn btn-primary" onClick={onClose}>
          Open customer
        </Link>
      </div>
    </div>
  );
}
