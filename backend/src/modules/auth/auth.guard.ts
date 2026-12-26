import {
  CanActivate,
  ExecutionContext,
  HttpStatus,
  Injectable,
  SetMetadata,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Permission, hasPermission } from '@cd/contracts';
import type { Request } from 'express';
import { AppError } from '../../common/errors.js';
import { AuthenticatedSession, AuthService } from './auth.service.js';

export const IS_PUBLIC_KEY = 'cd_is_public';
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const REQUIRED_PERMISSION_KEY = 'cd_required_permission';
export const RequirePermission = (permission: Permission) =>
  SetMetadata(REQUIRED_PERMISSION_KEY, permission);

export interface RequestWithSession extends Request {
  session?: AuthenticatedSession;
  requestId?: string;
}

/** What someone may still do while the workspace waits for them to add sign-in codes. */
const BEFORE_TWO_STEP_KEY = 'cd_before_two_step';
export const BeforeTwoStep = () => SetMetadata(BEFORE_TWO_STEP_KEY, true);

/** What someone may still change after the plan of the workspace has ended: their own sign-in, and leaving with the data. */
const AFTER_PLAN_KEY = 'cd_after_plan';
export const AfterPlanEnded = () => SetMetadata(AFTER_PLAN_KEY, true);

export const CurrentSession = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthenticatedSession => {
    const req = ctx.switchToHttp().getRequest<RequestWithSession>();
    if (!req.session) {
      throw new AppError('UNAUTHENTICATED', 'Authentication required', HttpStatus.UNAUTHORIZED);
    }
    return req.session;
  },
);

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

@Injectable()
export class SessionAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest<RequestWithSession>();
    const rawCookie = (req.cookies?.['cd_session'] as string | undefined) ?? '';
    const session = await this.auth.validateSession(rawCookie);
    if (!session) {
      throw new AppError('UNAUTHENTICATED', 'Valid session required', HttpStatus.UNAUTHORIZED);
    }
    req.session = session;

    // CSRF double-submit check on all state-changing requests (§9.2)
    if (!SAFE_METHODS.has(req.method.toUpperCase())) {
      const csrfHeader = req.headers['x-csrf-token'];
      const token = Array.isArray(csrfHeader) ? csrfHeader[0] : csrfHeader;
      if (!this.auth.verifyCsrf(session, token)) {
        throw new AppError('FORBIDDEN', 'Invalid or missing X-CSRF-Token', HttpStatus.FORBIDDEN);
      }
    }

    if (session.mustAddTwoStep && !this.reflector.get<boolean>(BEFORE_TWO_STEP_KEY, context.getHandler())) {
      throw new AppError('FORBIDDEN', 'Your company requires two-factor authentication. Set it up first.', HttpStatus.FORBIDDEN);
    }

    if (session.planEnded && !SAFE_METHODS.has(req.method.toUpperCase()) && !this.reflector.get<boolean>(AFTER_PLAN_KEY, context.getHandler())) {
      throw new AppError('FORBIDDEN', 'The plan has ended, so nothing can be changed. You can still look at everything and download it.', HttpStatus.FORBIDDEN);
    }

    const requiredPerm = this.reflector.getAllAndOverride<Permission | undefined>(
      REQUIRED_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (requiredPerm && !hasPermission(session.role, requiredPerm)) {
      throw new AppError('FORBIDDEN', `Missing permission: ${requiredPerm}`, HttpStatus.FORBIDDEN);
    }

    return true;
  }
}

