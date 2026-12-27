import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import DOMPurify from 'dompurify';
import { apiFetch } from '../../api/client';
import { SenderWarning } from '../../components/SenderWarning';
import type { QuoteLine, RfqDetail } from './types';

const squash = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();

/** What the buyer sent. The selected line is marked in the text, and marked text selects its line. */
export function SourcePane({
  rfq,
  lines,
  selectedId,
  openIds,
  onSelect,
}: {
  rfq: RfqDetail['rfq'];
  lines: QuoteLine[];
  selectedId: string | null;
  openIds: ReadonlySet<string>;
  onSelect: (lineId: string) => void;
}) {
  const { message } = rfq;
  const [tab, setTab] = useState('email');
  const markRef = useRef<HTMLButtonElement>(null);

  const rows = useMemo(() => {
    const unused = [...lines];
    return message.body_text.split(/\r?\n/).map((text) => {
      const key = squash(text);
      const at = key.length < 4 ? -1 : unused.findIndex((l) => l.raw_buyer_text && key.includes(squash(l.raw_buyer_text)));
      return { text, line: at >= 0 ? unused.splice(at, 1)[0] : undefined };
    });
  }, [message.body_text, lines]);
  const linesInText = rows.some((r) => r.line);

  const html = useMemo(
    () =>
      message.bodyHtml && !linesInText
        ? DOMPurify.sanitize(message.bodyHtml, { FORBID_TAGS: ['script', 'img', 'iframe', 'object', 'embed', 'style'] })
        : null,
    [message.bodyHtml, linesInText],
  );

  useEffect(() => {
    markRef.current?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  const attachment = message.attachments.find((a) => a.id === tab);
  const { data: source } = useQuery({
    queryKey: ['rfq', rfq.id, 'source', tab],
    queryFn: () => apiFetch<{ url: string }>(`/v1/rfqs/${rfq.id}/source/${tab}`),
    enabled: Boolean(attachment),
  });

  return (
    <section aria-label="What the buyer sent" className="flex min-h-0 flex-col bg-white">
      {message.attachments.length > 0 && (
        <div role="tablist" className="flex gap-4 overflow-x-auto border-b border-slate-200 px-5 pt-3">
          {[{ id: 'email', filename: 'Email' }, ...message.attachments].map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              onClick={() => setTab(t.id)}
              className={`max-w-44 shrink-0 truncate border-b-2 pb-2 text-sm ${
                tab === t.id ? 'border-blue-600 font-semibold text-blue-700' : 'border-transparent text-slate-600'
              }`}
            >
              {t.filename}
            </button>
          ))}
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-auto px-5 py-4 text-sm">
        {!attachment ? (
          <>
            <div className="mb-4">
              <div className="font-semibold">{message.sender_name ?? message.sender_address}</div>
              {message.sender_name && <div className="text-xs text-slate-500">{message.sender_address}</div>}
            </div>
            {message.sender_check === 'fail' && (
              <div className="mb-4">
                <SenderWarning address={message.sender_address} />
              </div>
            )}
            {html ? (
              <div className="leading-relaxed [&_a]:underline [&_td]:pr-3" dangerouslySetInnerHTML={{ __html: html }} />
            ) : (
              <div className="leading-7 text-slate-800">
                {rows.map((row, i) =>
                  row.line ? (
                    <button
                      key={i}
                      ref={row.line.id === selectedId ? markRef : undefined}
                      type="button"
                      onClick={() => onSelect(row.line!.id)}
                      className={`-mx-1.5 block w-[calc(100%+0.75rem)] rounded-md px-1.5 text-left ${
                        row.line.id === selectedId
                          ? 'bg-blue-600 text-white'
                          : openIds.has(row.line.id)
                            ? 'bg-amber-200 hover:bg-amber-300'
                            : 'hover:bg-slate-100'
                      }`}
                    >
                      {row.text}
                    </button>
                  ) : (
                    <div key={i} className="min-h-3.5">
                      {row.text}
                    </div>
                  ),
                )}
              </div>
            )}
          </>
        ) : !source ? (
          <div className="text-slate-500">Opening {attachment.filename}…</div>
        ) : (
          <div className="flex h-full flex-col gap-3">
            <a href={source.url} target="_blank" rel="noopener noreferrer" className="font-medium text-blue-700 underline">
              Open {attachment.filename} in a new tab
            </a>
            {attachment.mime_type.startsWith('image/') ? (
              <img src={source.url} alt={attachment.filename} className="max-w-full" />
            ) : attachment.mime_type === 'application/pdf' ? (
              <iframe src={source.url} title={attachment.filename} className="min-h-80 w-full flex-1 border border-slate-200" />
            ) : (
              <ol className="leading-7 text-slate-800">
                {lines
                  .filter((l) => l.raw_buyer_text)
                  .map((l) => (
                    <li key={l.id}>
                      <button
                        type="button"
                        onClick={() => onSelect(l.id)}
                        className={`w-full rounded-md px-1.5 text-left ${
                          l.id === selectedId ? 'bg-blue-600 text-white' : openIds.has(l.id) ? 'bg-amber-200' : 'hover:bg-slate-100'
                        }`}
                      >
                        {l.raw_buyer_text}
                      </button>
                    </li>
                  ))}
              </ol>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
