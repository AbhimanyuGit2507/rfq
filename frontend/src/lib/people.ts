export interface Invitee {
  email: string;
  name?: string;
}

const ADDRESS = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;

/** "Ruiz, Kim" is how an address book writes Kim Ruiz. */
const said = (name: string) => name.replace(/^([^,]+),\s*(.+)$/, '$2 $1').trim();

/** Reads a pasted list of colleagues: one on each line, separated by commas, or copied from an address book. */
export function readAddresses(text: string): { people: Invitee[]; unreadable: string[] } {
  const people = new Map<string, Invitee>();
  const unreadable: string[] = [];
  const add = (address: string, name = '') => {
    const email = address.toLowerCase();
    if (!people.has(email)) people.set(email, name ? { email, name } : { email });
  };
  // Addresses with a name first: a comma may be part of the name.
  const rest = text.replace(/(?:"([^"\n]*)"|([^"<>,;\n]*))\s*<([^<>\s]+@[^<>\s]+)>/g, (_, quoted?: string, plain?: string, address = '') => {
    add(address, said((quoted ?? plain ?? '').trim()));
    return ',';
  });
  for (const part of rest.split(/[,;\n]/).map((p) => p.trim()).filter(Boolean)) {
    const words = part.split(/\s+/);
    if (words.every((w) => ADDRESS.test(w))) words.forEach((w) => add(w));
    else unreadable.push(part);
  }
  // In the order they were written.
  const order = text.toLowerCase();
  return { people: [...people.values()].sort((a, b) => order.indexOf(a.email) - order.indexOf(b.email)), unreadable };
}
