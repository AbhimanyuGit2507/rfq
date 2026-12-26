/** A database keeps neither of these: a zero character, and half of a character that takes two. */
export const storable = (text: string): string => text.replaceAll('\u0000', '').replace(/\p{Cs}/gu, '\ufffd');

/** For JSON.parse: every text in it as it can be stored. */
export const storableValue = (_key: string, value: unknown): unknown => (typeof value === 'string' ? storable(value) : value);

/** A file name for a storage key. The end is kept, because it says what kind of file it is. */
export const keyName = (filename: string): string => filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100);
