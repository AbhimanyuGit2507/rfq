import { compilePack } from '@cd/vertical-packs/rules';

/** Names are written the way ERP item lists write them. */
export interface ShelfItem {
  sku: string;
  name: string;
  /** Dollars each. Made up. */
  price: string;
}

export type RulePack = ReturnType<typeof compilePack>;

/** One supplier's items and an email to try on them. */
export interface Example {
  name: string;
  pack: RulePack;
  shelf: ShelfItem[];
  sample: string;
  /** For any product: words the AI found to mean the same. There is no AI on the page, so these are written down. */
  pairs?: Array<{ buyer: string; item: string }>;
}

/**
 * What the public pages say about one trade. Every line in here that says what the rules do with it is held against
 * the rules in `reader.test.ts`.
 */
export interface Trade extends Example {
  /** Its address. */
  path: string;
  title: string;
  lead: string;
  /** One line of a request in pieces, with what each is taken for in words and in the rules. */
  anatomy: Array<{ wrote: string; is?: string; facts?: Record<string, unknown> }>;
  /** What stays open, and why. */
  stops: Array<{ wrote: string; says: string; why: string }>;
  /** The same item as a buyer writes it and as an item list has it. */
  sameAs: Array<{ buyer: string; list: string }>;
  test: { title: string; text: string; limits: string };
  /** What a visitor may expect and will not get. */
  not: string;
  photo?: { name: string; width: number; height: number; widths?: [number, number]; alt: string };
}
