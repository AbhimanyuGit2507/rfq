import { expect, it } from 'vitest';
import { answersFor } from './OrderReviewPage';

const labels = (kind: string, data?: object) => answersFor({ kind, data } as never).map((a) => a.resolution);

it('never offers a quantity that could not be read', () => {
  expect(labels('QTY_CHANGED', { orderQty: '12' })).toEqual(['accept_po', 'keep_quote']);
  expect(labels('QTY_CHANGED', { orderQty: null })).toEqual(['keep_quote']);
});

it('asks for a look at a file that could not be read', () => {
  expect(labels('FILE_NOT_READ')).toEqual(['checked']);
});
