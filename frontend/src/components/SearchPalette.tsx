import React, { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { apiFetch } from '../api/client';
import { Modal } from './Modal';

interface Results {
  requests: Array<{ id: string; subject: string | null; sender: string; quoteNumber: string | null }>;
  customers: Array<{ id: string; name: string }>;
  items: Array<{ id: string; sku: string; name: string }>;
}

/** Ctrl K, Cmd K or "/" from anywhere: quotes, requests, customers, items and screens. */
export function SearchPalette({
  open,
  onOpen,
  onClose,
  screens,
}: {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  screens: Array<{ to: string; label: string }>;
}) {
  const navigate = useNavigate();
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // A page may use the key itself, and one dialog at a time is enough.
      if (e.defaultPrevented || document.querySelector('dialog[open]')) return;
      const typing = (e.target as HTMLElement).closest('input, textarea, select, [contenteditable]');
      if ((e.key === 'k' && (e.metaKey || e.ctrlKey)) || (e.key === '/' && !typing)) {
        e.preventDefault();
        onOpen();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onOpen]);

  useEffect(() => {
    if (open) {
      setQ('');
      setAt(0);
      input.current?.focus();
    }
  }, [open]);

  const term = q.trim();
  const { data } = useQuery({
    queryKey: ['search', term],
    queryFn: () => apiFetch<Results>(`/v1/search?q=${encodeURIComponent(term)}`),
    enabled: open && term.length >= 2,
    placeholderData: (previous) => previous,
  });
  const found = term.length >= 2 ? data : undefined;

  const hits = [
    ...(found?.requests ?? []).map((r) => ({
      key: `r${r.id}`,
      kind: r.quoteNumber ?? 'Request',
      label: r.subject || r.sender,
      to: `/rfq/${r.id}`,
    })),
    ...(found?.customers ?? []).map((c) => ({ key: `c${c.id}`, kind: 'Customer', label: c.name, to: `/customers/${c.id}` })),
    ...(found?.items ?? []).map((i) => ({
      key: `i${i.id}`,
      kind: i.sku,
      label: i.name,
      to: `/catalog?q=${encodeURIComponent(i.sku)}`,
    })),
    ...screens
      .filter((s) => !term || s.label.toLowerCase().includes(term.toLowerCase()))
      .map((s) => ({ key: s.to, kind: 'Go to', label: s.label, to: s.to })),
  ];

  const go = (to: string) => {
    onClose();
    navigate(to);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      setAt((i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % Math.max(1, hits.length));
    } else if (e.key === 'Enter' && hits[at]) {
      e.preventDefault();
      go(hits[at].to);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Search" maxWidthClass="max-w-xl">
      <input
        ref={input}
        className="field w-full"
        role="combobox"
        aria-expanded="true"
        aria-controls="search-hits"
        aria-activedescendant={hits[at] ? `hit-${at}` : undefined}
        aria-label="Search quotes, requests, customers and items"
        placeholder="Quote number, buyer, customer or item"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setAt(0);
        }}
        onKeyDown={onKeyDown}
      />
      <ul id="search-hits" role="listbox" aria-label="Results" className="mt-3 max-h-80 overflow-y-auto">
        {hits.map((h, i) => (
          <li
            key={h.key}
            id={`hit-${i}`}
            role="option"
            aria-selected={i === at}
            onMouseMove={() => setAt(i)}
            onClick={() => go(h.to)}
            className={`flex cursor-pointer gap-3 rounded-lg px-3 py-2 text-sm ${i === at ? 'bg-blue-50' : ''}`}
          >
            <span className="w-28 shrink-0 truncate text-slate-500">{h.kind}</span>
            <span className="min-w-0 truncate">{h.label}</span>
          </li>
        ))}
      </ul>
      {term.length >= 2 && !hits.length && <p className="text-sm text-slate-600">Nothing matches “{term}”.</p>}
    </Modal>
  );
}
