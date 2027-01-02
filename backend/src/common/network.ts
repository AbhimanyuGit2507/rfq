/** What counts as one place on the internet: an IPv4 address, or for IPv6 the largest block that a single customer is given. */
export function networkOf(ip: string | null | undefined): string {
  const address = (ip ?? '').toLowerCase().replace(/^::ffff:(?=\d+\.)/, '').replace(/%.*$/, '');
  if (!address.includes(':')) return address;
  const [head = [], tail] = address.split('::').map((part) => part.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : [...head];
  return groups.slice(0, 3).join(':');
}
