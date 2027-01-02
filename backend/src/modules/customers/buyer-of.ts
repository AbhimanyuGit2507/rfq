export interface BuyerContact {
  name: string | null;
  address: string | null;
}

/** Whom to write to about a request. One that a colleague pasted or uploaded came from the buyer, not from them. */
export function buyerOf(message: { channel: string; sender_name: string | null; sender_address: string }, header: unknown): BuyerContact {
  if (message.channel !== 'UPLOAD') {
    return { name: message.sender_name, address: message.sender_address.includes('@') ? message.sender_address : null };
  }
  const { contact } = (header ?? {}) as { contact?: { name?: string | null; email?: string | null } };
  return { name: contact?.name ?? null, address: contact?.email ?? null };
}

const ADDRESS = /[^\s<>"()[\]:;,]+@[^\s<>"()[\]:;,]+\.[a-z]{2,}/i;
const asName = (text: string) => {
  const name = text.split(/[<[(]/)[0]!.replace(/["']/g, '').trim();
  return name && !name.includes('@') ? name.slice(0, 200) : null;
};

/** The buyer a pasted email was copied from: its first "From:" line, or else the one address it is signed with. */
export function pastedFrom(text: string): BuyerContact {
  const line = /^[ \t>*]*From:[ \t*]*(.+)$/im.exec(text)?.[1];
  if (line) return { name: asName(line), address: ADDRESS.exec(line)?.[0]?.toLowerCase() ?? null };
  const end = text.split('\n').map((l) => l.trim()).filter(Boolean).slice(-6);
  const signed = end.filter((l) => ADDRESS.test(l) && !/^(to|cc|bcc|subject)\s*:/i.test(l)).map((l) => ADDRESS.exec(l)![0].toLowerCase());
  return { name: null, address: new Set(signed).size === 1 ? signed[0]! : null };
}
