import { beforeEach, expect, it, vi } from 'vitest';
import { placeToReturn, rememberPlace, signedIn, signedOut } from './return-to';

beforeEach(() => {
  const kept = new Map<string, string>();
  vi.stubGlobal('sessionStorage', {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
    removeItem: (k: string) => void kept.delete(k),
  });
  signedIn();
});

it('leads back to the page a link was for, once', () => {
  rememberPlace('/rfq/12?line=3');
  expect(placeToReturn()).toBe('/rfq/12?line=3');
  signedIn();
  expect(placeToReturn()).toBe('/today');
});

it('does not lead the next person to where the last one signed out', () => {
  signedOut();
  rememberPlace('/customers/7');
  expect(placeToReturn()).toBe('/today');
  signedIn();
  rememberPlace('/customers/7');
  expect(placeToReturn()).toBe('/customers/7');
});
