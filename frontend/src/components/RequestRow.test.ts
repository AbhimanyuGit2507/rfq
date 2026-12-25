import { describe, expect, it } from 'vitest';
import { type InboxItem, nextStep } from './RequestRow';

const row = {
  status: 'drafted', changeCount: null, quotationId: 'q', quoteStatus: 'draft', customerName: 'Gulf Marine', lineCount: 2, openLineCount: 0, criticalCount: 1,
  reasons: ['Quotes over 500.00 go to a manager'],
} as unknown as InboxItem;

describe('what a request needs next', () => {
  it('is a manager until one has approved, and then only sending', () => {
    expect(nextStep(row)).toEqual({ text: 'Quotes over 500.00 go to a manager', state: 'manager' });
    expect(nextStep({ ...row, quoteStatus: 'approved' })).toEqual({ text: 'Approved, ready to send', state: 'settled' });
  });
});
