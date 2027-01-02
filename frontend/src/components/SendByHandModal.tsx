import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { HexMark } from './HexMark';
import { Modal } from './Modal';

/** For somebody whose mailbox is not connected: the reply and the PDF to take along, and a word when it is sent. */
export function SendByHandModal({ open, onClose, canConnect, onCopy, onPdf, onSent }: { open: boolean; onClose: () => void; canConnect: boolean; onCopy: () => Promise<boolean>; onPdf: () => Promise<boolean>; onSent: () => Promise<void> }) {
  const [did, setDid] = useState({ copy: false, pdf: false });
  const [busy, setBusy] = useState(false);
  const step = (key: 'copy' | 'pdf', text: string, label: string, run: () => Promise<boolean>) => (
    <li className="flex flex-wrap items-center gap-3 py-3">
      <HexMark state={did[key] ? 'settled' : 'open'} className="h-5 w-5 shrink-0" />
      <span className="min-w-0 flex-1 basis-48">{text}</span>
      <button type="button" className="btn" onClick={() => void run().then((ok) => ok && setDid((d) => ({ ...d, [key]: true })))}>
        {label}
      </button>
    </li>
  );
  return (
    <Modal open={open} onClose={onClose} title="Send the quote" subtitle="From your own email, in two steps.">
      <ol className="divide-y divide-slate-200 border-y border-slate-200">
        {step('copy', 'Copy the reply and paste it into your answer to the buyer. It has a link where they can accept.', 'Copy the reply', onCopy)}
        {step('pdf', 'Download the PDF and attach it.', 'Download the PDF', onPdf)}
      </ol>
      {canConnect && (
        <p className="mt-4 text-slate-700">
          <Link to="/email" className="link">
            Connect your email
          </Link>{' '}
          and the next quote goes out from here with one click.
        </p>
      )}
      <div className="mt-5 flex justify-end gap-2">
        <button type="button" className="btn" onClick={onClose}>
          Not yet
        </button>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void onSent().finally(() => setBusy(false));
          }}
        >
          I have sent it
        </button>
      </div>
    </Modal>
  );
}
