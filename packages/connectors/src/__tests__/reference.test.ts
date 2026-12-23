import { describe, expect, it } from 'vitest';
import { buildErpReference, buildOrderErpReference, idempotencyGuid } from '../reference.js';

describe('buildErpReference', () => {
  it('turns a standard quote number and version into a readable 11 character reference', () => {
    expect(buildErpReference('Q-2026-000123', 2)).toBe('Q26000123-2');
  });

  it('is unique for every quote and version, and never longer than QuickBooks allows', () => {
    const seen = new Map<string, string>();
    const prefixes = ['Q', 'QT', 'ACME', 'q'];
    for (const prefix of prefixes) {
      for (let seq = 1; seq <= 1200; seq += 1) {
        for (const version of [1, 2, 9, 10, 11, 35, 36, 100]) {
          const number = `${prefix}-2026-${String(seq).padStart(6, '0')}`;
          const ref = buildErpReference(number, version);
          expect(ref.length).toBeLessThanOrEqual(11);
          const key = `${number}|${version}`;
          expect(seen.get(ref), `${key} collides with ${seen.get(ref)}`).toBeUndefined();
          seen.set(ref, key);
        }
      }
    }
  });

  it('keeps sequences above 999999 and other years distinct', () => {
    const refs = ['Q-2026-1000123', 'Q-2026-000123', 'Q-2027-000123', 'Q-2126-000123'].map((n) => buildErpReference(n, 1));
    expect(new Set(refs).size).toBe(4);
    for (const r of refs) expect(r.length).toBeLessThanOrEqual(11);
  });

  it('gives each purchase order its own stable reference that no quote reference can equal', () => {
    const a = buildOrderErpReference('3f0c6f0e-0000-4000-8000-000000000001');
    const b = buildOrderErpReference('3f0c6f0e-0000-4000-8000-000000000002');
    expect(a).not.toBe(b);
    expect(buildOrderErpReference('3f0c6f0e-0000-4000-8000-000000000001')).toBe(a);
    expect(a).toMatch(/^P[0-9A-Z]{10}$/);
  });
});

describe('idempotencyGuid', () => {
  it('derives the same valid GUID from the same key every time', () => {
    const g = idempotencyGuid('key-1');
    expect(g).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(idempotencyGuid('key-1')).toBe(g);
    expect(idempotencyGuid('key-2')).not.toBe(g);
  });
});
