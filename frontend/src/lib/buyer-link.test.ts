import { describe, expect, it } from 'vitest';
import { ApiError } from '../api/client';
import { linkProblem } from './buyer-link';

describe('what a buyer reads when a quote does not open', () => {
  it('only calls a link dead when the server says so', () => {
    expect(linkProblem(new ApiError('NOT_FOUND', 'x', 404))).toMatchObject({ title: 'This link no longer works', retry: false });
    expect(linkProblem(new ApiError('INVALID_TRANSITION', 'This quote has been revised. Ask your supplier for the new link.', 409))).toEqual({
      title: 'This quote was replaced',
      text: 'This quote has been revised. Ask your supplier for the new link.',
      retry: false,
    });
  });
  it('offers to try again when only the connection or the server failed', () => {
    for (const e of [new TypeError('Failed to fetch'), new ApiError('INTERNAL', 'x', 500), new ApiError('RATE_LIMITED', 'x', 429)])
      expect(linkProblem(e)).toMatchObject({ title: 'Your quote could not be opened', retry: true });
  });
});
