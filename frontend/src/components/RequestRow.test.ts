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

  it('is nothing once the buyer has accepted, or the request is closed', () => {
    expect(nextStep({ ...row, quoteStatus: 'approved', quoteOutcome: 'won' })?.text).toBe('Accepted');
    expect(nextStep({ ...row, quoteStatus: 'sent', quoteOutcome: 'lost' })?.text).toBe('Lost');
    expect(nextStep({ ...row, status: 'closed', failureCode: 'set_aside' })?.text).toBe('Closed');
  });

  it('does not ask anything of someone who can only look', () => {
    const open = { ...row, openLineCount: 1, customerName: null };
    expect(nextStep(open)?.text).toBe('Select a customer, 1 of 2 lines needs review');
    expect(nextStep(open, false)?.text).toBe('Unknown customer, 1 of 2 lines open');
  });

  it('says that mail was kept, not that it could not be read, when the plan had ended', () => {
    const failed = { ...row, quotationId: null, status: 'failed' };
    expect(nextStep({ ...failed, failureCode: 'understand.extract.failed' })?.text).toBe('Could not be read');
    expect(nextStep({ ...failed, failureCode: 'plan.ended' })).toEqual({ text: 'On hold until your plan is renewed', state: 'open' });
  });
});
