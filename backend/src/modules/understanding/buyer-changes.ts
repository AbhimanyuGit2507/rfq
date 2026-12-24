import type { ReadChangesOutput } from '../llm/llm.types.js';

/** One change a buyer asked for in answer to a quote. */
export interface BuyerChange {
  action: 'quantity' | 'remove' | 'add';
  /** The line of the quote it is about. null for an item to add. */
  lineNo: number | null;
  item: string;
  /** What the quote says now. */
  from: string | null;
  qty: string | null;
  uom: string | null;
  /** The buyer's own words. */
  text: string;
  /** Only for an item to add. */
  partNumber?: string | null;
}

export interface QuotedLine {
  lineNo: number;
  qty: string;
  uom: string;
  item: string;
}

/** The buyer wrote this very number, and not only as part of a longer one. */
const wrote = (body: string, qty: string) =>
  (body.replace(/(\d),(?=\d{3}\b)/g, '$1').match(/\d+(?:\.\d+)?/g) ?? []).some((n) => Number(n) === Number(qty));

/** "Please also add 75 lock nuts" without its first words. They say nothing about the item, and any other word may. */
export const askedItem = (text: string): string =>
  text.replace(/^\s*(?:(?:please|also|and|add|can|could|would|you|we|i|need|want|like|to|include|quote)\b[\s,]*)+/i, '') || text;

/** Keeps what can be done to the quote as it is written. Anything a model may have worked out itself goes to the rep in the buyer's words. */
export function checkChanges(read: ReadChangesOutput['changes'], lines: readonly QuotedLine[], body: string): { changes: BuyerChange[]; unclear: string[] } {
  const perLine = new Map<number, Set<string>>();
  for (const c of read) {
    if (c.action === 'add' || c.lineNo === null) continue;
    perLine.set(c.lineNo, (perLine.get(c.lineNo) ?? new Set()).add(`${c.action} ${c.qty} ${c.uom}`));
  }
  const changes: BuyerChange[] = [];
  const unclear: string[] = [];
  for (const c of read) {
    const qty = c.qty !== null && Number(c.qty) > 0 && wrote(body, c.qty) ? c.qty : null;
    if (c.action === 'add') {
      const item = c.description ?? c.partNumber ?? c.text;
      changes.push({ action: 'add', lineNo: null, item, from: null, qty, uom: c.uom, text: c.text, partNumber: c.partNumber });
      continue;
    }
    const line = lines.find((l) => l.lineNo === c.lineNo);
    if (!line || perLine.get(line.lineNo)!.size > 1 || (c.action === 'quantity' && qty === null)) {
      unclear.push(c.text);
      continue;
    }
    const same = c.action === 'quantity' && Number(qty) === Number(line.qty) && (c.uom ?? line.uom).toLowerCase() === line.uom.toLowerCase();
    if (same || changes.some((o) => o.lineNo === line.lineNo)) continue;
    const quantity = c.action === 'quantity';
    changes.push({ action: c.action, lineNo: line.lineNo, item: line.item, from: `${line.qty} ${line.uom}`, qty: quantity ? qty : null, uom: quantity ? c.uom : null, text: c.text });
  }
  return { changes, unclear };
}
