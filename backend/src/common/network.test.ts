import { expect, it } from 'vitest';
import { networkOf } from './network.js';

it('takes an IPv4 address as it is, also when it is written as IPv6', () => {
  expect(networkOf('203.0.113.7')).toBe('203.0.113.7');
  expect(networkOf('::ffff:203.0.113.7')).toBe('203.0.113.7');
  expect(networkOf(null)).toBe('');
});

it('takes an IPv6 address for the block it is in', () => {
  expect(networkOf('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1');
  expect(networkOf('2001:db8::5')).toBe('2001:db8:0');
  expect(networkOf('2001:db8::1')).toBe(networkOf('2001:db8::ffff:1'));
  expect(networkOf('2001:db8:1:2::1')).toBe(networkOf('2001:db8:1:3::1'));
  expect(networkOf('2001:db8:1::1')).not.toBe(networkOf('2001:db8:2::1'));
});
