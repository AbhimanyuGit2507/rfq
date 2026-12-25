import { CanActivate, ExecutionContext, HttpStatus, Injectable, createParamDecorator } from '@nestjs/common';
import type { Request } from 'express';
import { AppError } from '../../common/errors.js';
import { type Operator, OperatorAuthService } from './operator-auth.service.js';

export const OPERATOR_COOKIE = 'cd_operator';
type OperatorRequest = Request & { operator?: Operator };

export const CurrentOperator = createParamDecorator((_data: unknown, ctx: ExecutionContext): Operator => {
  const { operator } = ctx.switchToHttp().getRequest<OperatorRequest>();
  if (!operator) throw new AppError('UNAUTHENTICATED', 'Sign in first', HttpStatus.UNAUTHORIZED);
  return operator;
});

/** Stands on the whole super admin controller. A customer's sign-in does not pass it. */
@Injectable()
export class OperatorGuard implements CanActivate {
  constructor(private readonly auth: OperatorAuthService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<OperatorRequest>();
    const token = (req.cookies as Record<string, unknown> | undefined)?.[OPERATOR_COOKIE];
    const operator = typeof token === 'string' ? await this.auth.session(token) : null;
    if (!operator) throw new AppError('UNAUTHENTICATED', 'Sign in first', HttpStatus.UNAUTHORIZED);
    if (req.method !== 'GET' && !this.auth.csrfOk(operator, req.headers['x-csrf-token'])) {
      throw new AppError('FORBIDDEN', 'Invalid or missing X-CSRF-Token', HttpStatus.FORBIDDEN);
    }
    req.operator = operator;
    return true;
  }
}
