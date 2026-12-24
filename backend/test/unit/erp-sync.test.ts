import { describe, expect, it } from 'vitest';
import './env.js';
import { needsFullRead } from '../../src/modules/erp/erp-sync.processor.js';

const at = (iso: string) => new Date(iso);

describe('needsFullRead', () => {
  const night = at('2026-06-10T07:30:00Z'); // 02:30 in Chicago
  const day = at('2026-06-10T17:00:00Z'); // noon in Chicago
  const tz = 'America/Chicago';

  it('reads everything the first time, whatever the hour', () => {
    expect(needsFullRead(null, day, tz)).toBe(true);
  });

  it('reads everything once a week, at night where the distributor is', () => {
    expect(needsFullRead(at('2026-06-05T07:00:00Z'), night, tz)).toBe(false);
    expect(needsFullRead(at('2026-06-02T07:00:00Z'), day, tz)).toBe(false);
    expect(needsFullRead(at('2026-06-02T07:00:00Z'), night, tz)).toBe(true);
    expect(needsFullRead(at('2026-06-02T07:00:00Z'), night, 'Asia/Tokyo')).toBe(false);
  });

  it('stops waiting for the night when that computer is never on then', () => {
    expect(needsFullRead(at('2026-05-31T07:00:00Z'), day, tz)).toBe(true);
  });
});
