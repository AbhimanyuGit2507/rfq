import { HttpStatus } from '@nestjs/common';
import { constantTimeEqual } from '../../common/crypto.js';
import { AppError } from '../../common/errors.js';

/**
 * Checks a value the provider sent against the expected one. A webhook whose secret has not been
 * configured is closed, not open: without a secret nobody can be told apart from the provider.
 */
export function verifyWebhook(
  name: string,
  secret: string,
  received: string | undefined,
  expected: (secret: string) => string,
): void {
  if (!secret) {
    throw new AppError('UNAUTHENTICATED', `${name} webhook is not configured`, HttpStatus.UNAUTHORIZED);
  }
  if (!received || !constantTimeEqual(expected(secret), received)) {
    throw new AppError('UNAUTHENTICATED', `Invalid ${name} webhook signature`, HttpStatus.UNAUTHORIZED);
  }
}
