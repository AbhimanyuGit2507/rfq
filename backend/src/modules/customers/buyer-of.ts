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

/** The first "From:" line of a pasted email: the buyer it was copied from. */
export function pastedFrom(text: string): BuyerContact {
  const line = /^[ \t>*]*From:[ \t*]*(.+)$/im.exec(text)?.[1] ?? '';
  const address = /[^\s<>"()[\]:;,]+@[^\s<>"()[\]:;,]+\.[a-z]{2,}/i.exec(line)?.[0]?.toLowerCase() ?? null;
  const name = line.split(/[<[(]/)[0]!.replace(/["']/g, '').trim();
  return { name: name && !name.includes('@') ? name.slice(0, 200) : null, address };
}
