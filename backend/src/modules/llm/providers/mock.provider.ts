import { LlmProviderAdapter, ProviderInvokeResult } from '../llm.types.js';

/**
 * Deterministic offline provider for CI, integration tests, and key-free local development.
 * Uses rule-based parsing over the prompt JSON payload so pipeline stages execute end-to-end.
 */
export class MockLlmProvider implements LlmProviderAdapter {
  readonly name = 'mock';

  async invoke(params: {
    model: string;
    systemPrompt: string;
    userPrompt: string;
    imagesBase64?: string[];
    timeoutMs: number;
  }): Promise<ProviderInvokeResult> {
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
      const descIdx = findIdx(/desc|item|product|name/);
      out = {
        qty: qtyIdx,
        uom: findIdx(/uom|unit/),
        partNumber: findIdx(/part|p\/n|sku|mpn|pn/),
        description: descIdx,
        customerPartNumber: findIdx(/cust.*part|buyer.*p\/n/),
        manufacturer: findIdx(/mfr|mfg|brand|manufacturer/),
        lineNumber: findIdx(/^line|^#$|^item\s*#/),
        notes: findIdx(/note|comment|remark/),
        attributes: {},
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
        .filter((l) => l.length > 3 && /\d/.test(l) && !/^(hi|hello|thanks|regards|please quote)/i.test(l));
      const lines = rawLines.map((raw, i) => {
        const m = raw.match(/^(?:[-*•]|\d+[.)])?\s*(\d+(?:\.\d+)?)\s*([a-zA-Z]{1,6})?\s+(.+)$/);
        return {
          lineNo: i + 1,
          rawText: raw,
          qty: m?.[1] ?? '1',
          uomRaw: m?.[2] ?? null,
          partNumberRaw: null,
          descriptionRaw: (m?.[3] ?? raw).trim(),
          attributes: {},
        };
      });
      out = sys.includes('TASK:read_scan')
        ? {
            lines:
              lines.length > 0
                ? lines
                : [
                    {
                      lineNo: 1,
                      rawText: '24 ea 1/2-13 x 2 304 SS hex bolt',
                      qty: '24',
                      uomRaw: 'ea',
                      partNumberRaw: null,
                      descriptionRaw: '1/2-13 x 2 304 SS hex bolt',
                      attributes: {},
                    },
                  ],
          }
        : { lines };
    } else if (sys.includes('TASK:extract_header')) {
      const body = String(payload.body ?? '');
      const refMatch = body.match(/(?:RFQ|PO|Ref(?:erence)?)\s*#?\s*[:-]?\s*([A-Z0-9-]{3,20})/i);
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
      const priceMatch = body.match(/\$(\d+(?:\.\d+)?)/);
      const leadMatch = body.match(/(\d+)\s*days?/i);
      out = {
        lines: reqLines.map((rl) => ({
          lineRef: rl.lineRef,
          description: rl.description,
          unitPrice: priceMatch?.[1] ?? '15.00',
          uom: rl.uom || 'EA',
          leadTimeDays: leadMatch ? Number(leadMatch[1]) : 7,
          moq: null,
        })),
        validUntil: null,
        freightAmount: null,
      };
    } else if (sys.includes('TASK:copilot')) {
      const q = String(payload.question ?? '');
      const contextText = String(payload.contextSummary ?? '');
      if (/create draft|add line|schedule follow/i.test(q)) {
        out = {
          answer: `I prepared a guarded action preview for your request: "${q}". Please confirm below to execute.`,
          proposedAction: {
            type: /follow/i.test(q) ? 'schedule_followup' : /add line/i.test(q) ? 'add_quote_line' : 'create_draft_quote',
            summary: `Execute requested action: ${q.slice(0, 80)}`,
            params: { question: q },
          },
        };
      } else {
        out = {
          answer: contextText
            ? `Based on your shadow catalog and documents:\n${contextText}`
            : 'No matching records found in your tenant shadow data.',
          proposedAction: null,
        };
      }
    }

    return {
      rawText: JSON.stringify(out),
      inputTokens: 120,
      outputTokens: 80,
      costUsd: '0.000100',
    };
  }
}
