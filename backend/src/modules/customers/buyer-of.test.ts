import { expect, it } from 'vitest';
import { buyerOf, pastedFrom } from './buyer-of.js';

it('finds who wrote a pasted email', () => {
  expect(pastedFrom('From: Pat Jones <Pat@Buyer.test>\nSent: Monday')).toEqual({ name: 'Pat Jones', address: 'pat@buyer.test' });
  expect(pastedFrom('Hi\n\n> *From:* "Jones, Pat" [mailto:pat@buyer.test]\n')).toEqual({ name: 'Jones, Pat', address: 'pat@buyer.test' });
  expect(pastedFrom('From: pat@buyer.test')).toEqual({ name: null, address: 'pat@buyer.test' });
  expect(pastedFrom('Please quote 100 bolts')).toEqual({ name: null, address: null });
});

it('never takes the colleague who pasted it for the buyer', () => {
  const rep = { sender_name: 'Robin', sender_address: 'robin@seller.test' };
  expect(buyerOf({ ...rep, channel: 'UPLOAD' }, {})).toEqual({ name: null, address: null });
  expect(buyerOf({ ...rep, channel: 'UPLOAD' }, { contact: { name: 'Pat', email: 'pat@buyer.test' } })).toEqual({ name: 'Pat', address: 'pat@buyer.test' });
  expect(buyerOf({ ...rep, channel: 'EMAIL' }, {})).toEqual({ name: 'Robin', address: 'robin@seller.test' });
});
