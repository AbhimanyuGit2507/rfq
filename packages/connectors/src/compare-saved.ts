export interface SavedLine {
  qty: string | number | null;
  /** A unit price or a line amount, whichever both sides know. */
  money: string | number | null;
}

const same = (a: string | number | null, b: string | number | null, within: number) => a !== null && b !== null && Math.abs(Number(a) - Number(b)) <= within;

/** What the ERP saved against what it was sent, in words. Empty when they agree. */
export function compareSaved(
  sent: SavedLine[],
  saved: SavedLine[],
  say: { sameCustomer: boolean; moneyIs: 'comes to' | 'has a price of'; within: number },
): string[] {
  const out = say.sameCustomer ? [] : ['It is for another customer'];
  if (saved.length !== sent.length) return [...out, `It has ${saved.length} ${saved.length === 1 ? 'line' : 'lines'}, not ${sent.length}`];
  sent.forEach((l, i) => {
    const got = saved[i]!;
    if (l.qty !== null && !same(got.qty, l.qty, 0.00001)) out.push(`Line ${i + 1} has a quantity of ${got.qty ?? 'nothing'}, not ${l.qty}`);
    if (!same(got.money, l.money, say.within)) out.push(`Line ${i + 1} ${say.moneyIs} ${got.money ?? 'nothing'}, not ${l.money}`);
  });
  return out;
}
