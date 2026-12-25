import { ApiError } from '../api/client';

/** Only a clear answer from the server makes a link dead. Anything else may work in a minute. */
export function linkProblem(error: unknown): { title: string; text: string; retry: boolean } {
  const status = error instanceof ApiError ? error.status : 0;
  if (status === 409) return { title: 'This quote was replaced', text: (error as ApiError).message, retry: false };
  if (status === 404 || status === 410 || status === 400)
    return { title: 'This link no longer works', text: 'It has expired or was cut off when it was copied. Ask your supplier to send you a new one.', retry: false };
  return { title: 'Your quote could not be opened', text: 'The link is fine. Check your connection, then try again.', retry: true };
}
