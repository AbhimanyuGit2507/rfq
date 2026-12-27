/**
 * A number somebody typed, without the commas between its thousands. Null when it is no number, or when a comma
 * stands elsewhere: "12,50" is twelve and a half to many people, and must not become 1,250.
 */
export function typedNumber(text: string): string | null {
  const t = text.trim();
  if (!/^(?:\d+|[1-9]\d{0,2}(?:,\d{3})+)?(?:\.\d+)?$/.test(t) || t === '') return null;
  return t.replaceAll(',', '').replace(/^\./, '0.');
}
