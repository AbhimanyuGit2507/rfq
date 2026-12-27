import { LlmProviderAdapter, ProviderInvokeParams, ProviderInvokeResult } from '../llm.types.js';

/** Greetings, addresses and references that carry digits but ask for nothing. */
const NOT_AN_ITEM = /^(hi|hello|thanks|regards|please (quote|ship)|(ship|deliver|bill) to\b|(po|rfq|ref)\b)/i;

/**
 * Deterministic offline provider for CI, integration tests, and key-free local development.
 * Uses rule-based parsing over the prompt JSON payload so pipeline stages execute end-to-end.
 * It only reports what the input text states: it cannot see images, and it never supplies an item,
 * quantity, price or lead time that is not written there. Configuration refuses it in production.
 */
export class MockLlmProvider implements LlmProviderAdapter {
  readonly name = 'mock';

  async invoke(params: ProviderInvokeParams): Promise<ProviderInvokeResult> {
    const sys = params.systemPrompt;
    let payload: Record<string, unknown> = {};
    const jsonMatch = params.userPrompt.match(/INPUT_JSON:\n([\s\S]+)$/);
    if (jsonMatch?.[1]) {
      try {
        payload = JSON.parse(jsonMatch[1]) as Record<string, unknown>;
      } catch {
        payload = {};
      }
    }

    let out: unknown = {};

    if (sys.includes('TASK:classify')) {
      const subject = String(payload.subject ?? '').toLowerCase();
      const body = String(payload.body ?? '').toLowerCase();
      const attachments = Array.isArray(payload.attachments)
        ? (payload.attachments as Array<{ attachmentId: string }>).map((a) => a.attachmentId)
        : [];
      let intent: 'NEW_RFQ' | 'QUOTE_REVISION' | 'PURCHASE_ORDER' | 'ORDER_STATUS' | 'VENDOR_REPLY' | 'NOISE' = 'NEW_RFQ';
      if (/unsubscribe|newsletter|webinar/.test(subject + ' ' + body)) intent = 'NOISE';
      else if (/purchase order|\bpo\b/.test(subject)) intent = 'PURCHASE_ORDER';
      else if (/revis|change qty|update quote/.test(subject + ' ' + body)) intent = 'QUOTE_REVISION';
      else if (/status|tracking/.test(subject)) intent = 'ORDER_STATUS';
      out = {
        requests: [
          {
            intent,
            confidence: 0.94,
            attachmentIds: attachments,
            summary: String(payload.subject ?? 'Inbound buyer request').slice(0, 140),
          },
        ],
      };
    } else if (sys.includes('TASK:map_columns')) {
      const headers = Array.isArray(payload.headers) ? (payload.headers as string[]) : [];
      const findIdx = (re: RegExp) => {
        const idx = headers.findIndex((h) => re.test(h.toLowerCase()));
        return idx >= 0 ? idx : null;
      };
      const qtyIdx = findIdx(/qty|quantity|ord/);
      // "Item" beside "Description" holds a line number.
      const descIdx = findIdx(/desc/) ?? findIdx(/item(?!\s*#)|product|name/);
      const custPnIdx = findIdx(/(cust|your|buyer).*(part|p\/n|pn|item)/);
      const pnIdx = headers.findIndex((h, i) => i !== custPnIdx && /part|p\/n|sku|mpn|pn/.test(h.toLowerCase()));
      const priceIdx = findIdx(/unit\s*(price|cost)|price\s*(each|ea|\/)|^price$/);
      const uomIdx = headers.findIndex((h, i) => i !== priceIdx && /uom|unit|u\/m/.test(h.toLowerCase()));
      out = {
        qty: qtyIdx,
        uom: uomIdx >= 0 ? uomIdx : null,
        partNumber: pnIdx >= 0 ? pnIdx : null,
        description: descIdx,
        customerPartNumber: custPnIdx,
        unitPrice: priceIdx,
        manufacturer: findIdx(/mfr|mfg|brand|manufacturer/),
        lineNumber: findIdx(/^line|^#$|^item\s*#/),
        notes: findIdx(/note|comment|remark/),
        attributes: Object.fromEntries(
          [['diameter', findIdx(/^size$|^diameter$/)], ['length', findIdx(/^length$/)], ['grade', findIdx(/^grade$/)]].filter(([, i]) => i !== null),
        ),
        confidence: {
          qty: qtyIdx !== null ? 0.95 : 0.2,
          description: descIdx !== null ? 0.95 : 0.2,
        },
      };
    } else if (sys.includes('TASK:extract_lines') || sys.includes('TASK:read_scan')) {
      const body = String(payload.body ?? '');
      const rawLines = body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 3 && /\d/.test(l) && !NOT_AN_ITEM.test(l));
      const lines = rawLines.map((raw, i) => {
        const m = raw.match(/^(?:[-*•]|\d+[.)])?\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]{1,6})?\s+(.+)$/);
        return {
          lineNo: i + 1,
          rawText: raw,
          qty: m?.[1] ?? null,
          uomRaw: m?.[2] ?? null,
          partNumberRaw: null,
          descriptionRaw: (m?.[3] ?? raw).trim(),
          attributes: {},
        };
      });
      out = { lines };
    } else if (sys.includes('TASK:read_changes')) {
      const quoted = (payload.quoteLines ?? []) as Array<{ lineNo: number; qty: string }>;
      const none = { lineNo: null, qty: null, uom: null, partNumber: null, description: null };
      const rows = String(payload.body ?? '').split(/\r?\n/).map((l) => l.trim());
      const changes = rows.flatMap((text): object[] => {
        const instead = text.match(/(\d[\d.]*)\s*([a-z]+)?\s+instead of\s+(\d+)/i);
        if (instead) {
          const line = quoted.find((l) => Number(l.qty) === Number(instead[3]));
          return [{ ...none, action: 'quantity', lineNo: line?.lineNo ?? null, qty: instead[1], uom: instead[2] ?? null, text }];
        }
        const off = text.match(/remove line (\d+)/i);
        if (off) return [{ ...none, action: 'remove', lineNo: Number(off[1]), text }];
        const more = text.match(/also add (\d+)\s+([a-z]+)\s+(.+)/i);
        return more ? [{ ...none, action: 'add', qty: more[1], uom: more[2], description: more[3], text }] : [];
      });
      out = { changes, separateRequest: changes.length === 0 && rows.some((l) => /^\d+\s+[a-z]+\s+\S/i.test(l)) };
    } else if (sys.includes('TASK:extract_header')) {
      const body = String(payload.body ?? '');
      const refMatch = body.match(/\b((?:RFQ|PO)-[A-Z0-9-]{1,20}|(?<=\b(?:RFQ|PO|Ref|Reference)\s*#?\s*:?\s*)(?!-)[A-Z0-9-]{3,20})/i);
      const quoteMatch = body.match(/\b(Q-\d{4}-\d{6})\b/);
      const shipMatch = body.match(/ship\s*to\s*:\s*(.+)/i);
      out = {
        customerHints: { companyName: null, accountNumber: null },
        contact: { name: null, email: null, phone: null },
        shipTo: { raw: shipMatch?.[1]?.trim() ?? null },
        requestedDate: null,
        requestedDateRaw: null,
        buyerReference: refMatch?.[1] ?? null,
        quoteReference: quoteMatch?.[1] ?? null,
        notes: null,
      };
    } else if (sys.includes('TASK:enrich_item')) {
      const items = Array.isArray(payload.items) ? (payload.items as Array<{ id: string }>) : [];
      out = { items: items.map((it) => ({ id: it.id, specs: {} })) };
    } else if (sys.includes('TASK:rerank')) {
      const lines = Array.isArray(payload.lines)
        ? (payload.lines as Array<{ lineNo: number; candidates: Array<{ idShort: string }> }>)
        : [];
      out = {
        results: lines.map((l) => ({
          lineNo: l.lineNo,
          orderedIds: l.candidates.slice(0, 5).map((c) => c.idShort),
          conflicts: [],
        })),
      };
    } else if (sys.includes('TASK:draft_clarification')) {
      const qNum = String(payload.quoteNumber ?? 'your request');
      const items = Array.isArray(payload.missingFields) ? (payload.missingFields as string[]) : [];
      out = {
        subject: `Clarification needed for ${qNum}`,
        body: `Hello,\n\nCould you please confirm the following details for ${qNum}?\n- ${items.join('\n- ') || 'Missing quantities or specifications'}\n\nThank you!`,
      };
    } else if (sys.includes('TASK:draft_followup_opener')) {
      const qNum = String(payload.quoteNumber ?? 'your quote');
      out = { opener: `Checking in on ${qNum} to see if you need any updated lead times or quantities.` };
    } else if (sys.includes('TASK:parse_vendor_reply')) {
      const body = String(payload.body ?? '');
      const reqLines = Array.isArray(payload.requestLines)
        ? (payload.requestLines as Array<{ lineRef: string; description: string; uom: string }>)
        : [];
      // One requested line: its price is the only price in the reply. Several: a price belongs to
      // the line whose description is written next to it, otherwise it is left out.
      const replyRows = body.split(/\r?\n/);
      const statedFor = (rl: { lineRef: string; description: string }): string | null => {
        if (reqLines.length === 1) return body;
        const desc = rl.description.toLowerCase();
        return replyRows.find((r) => /\$\d/.test(r) && r.toLowerCase().includes(desc)) ?? null;
      };
      out = {
        lines: reqLines.flatMap((rl) => {
          const said = statedFor(rl);
          const price = said?.match(/\$(\d+(?:\.\d+)?)/)?.[1];
          if (!said || !price) return [];
          const lead = said.match(/(\d+)\s*days?/i);
          return [
            {
              lineRef: rl.lineRef,
              description: rl.description,
              unitPrice: price,
              uom: said.match(/\$[\d.]+\s*(?:\/|per\b)?\s*(ea|each|c|m|ft|bx|lb|cs|pk)\b/i)?.[1]?.toUpperCase() ?? null,
              leadTimeDays: lead ? Number(lead[1]) : null,
              moq: null,
            },
          ];
        }),
        validUntil: null,
        freightAmount: null,
      };
    } else if (sys.includes('TASK:assistant')) {
      out = pretendToAssist(payload);
    }

    return {
      rawText: JSON.stringify(out),
      inputTokens: 0,
      outputTokens: 0,
      costUsd: '0.000000',
    };
  }
}

/** Looks one thing up by the words of the question and reads the result back. Enough to walk through the pages offline. */
function pretendToAssist(payload: Record<string, unknown>): unknown {
  const question = String(payload.question ?? '');
  const results = (payload.results ?? []) as Array<{ tool: string; result: string }>;
  const has = (name: string) => ((payload.tools ?? []) as Array<{ name: string }>).some((t) => t.name === name);
  if (results.length) return { calls: [], answer: `This is what is in your records: ${results[0]!.result.replace(/[{}[\]"]/g, ' ').replace(/\s+/g, ' ').slice(0, 400)}`, next: ['What is waiting for me?'] };
  const number = question.match(/\bQ-[\w-]+/i)?.[0];
  const call = (tool: string, args: Record<string, string> = {}) => ({ calls: [{ tool, args: Object.entries(args).map(([key, value]) => ({ key, value })) }], answer: '', next: [] });
  if (number && /\b(won|lost)\b/i.test(question)) return call('propose_outcome', { quote: number, outcome: /\bwon\b/i.test(question) ? 'won' : 'lost', reason: '' });
  if (number) return call('quote_details', { number });
  if (/exception|duplicate|overbilled|money/i.test(question) && has('money_findings')) return call('money_findings');
  if (/stock|item|price/i.test(question)) return call('find_items', { text: question });
  if (/quote/i.test(question)) return call('find_quotes', { status: 'open' });
  return call('waiting');
}
