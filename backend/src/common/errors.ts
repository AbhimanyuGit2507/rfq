import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ApiErrorCode } from '@cd/contracts';
import type { Request, Response } from 'express';
import { reportError } from './error-tracking.js';
import { logJson } from './logger.js';

export class AppError extends HttpException {
  constructor(
    public readonly code: ApiErrorCode,
    message: string,
    status: HttpStatus,
    public readonly details?: Record<string, unknown>,
  ) {
    super({ code, message, details }, status);
  }
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request & { requestId?: string; session?: { tenantId: string } }>();
    const requestId = req?.requestId ?? 'unknown';

    if (exception instanceof AppError) {
      res.status(exception.getStatus()).json({
        error: {
          code: exception.code,
          message: exception.message,
          details: exception.details,
          requestId,
        },
      });
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      const code: ApiErrorCode =
        status === 401
          ? 'UNAUTHENTICATED'
          : status === 403
            ? 'FORBIDDEN'
            : status === 404
              ? 'NOT_FOUND'
              : status === 409
                ? 'VERSION_CONFLICT'
                : status === 429
                  ? 'RATE_LIMITED'
                  : 'VALIDATION_FAILED';
      const msg =
        typeof body === 'string'
          ? body
          : typeof body === 'object' && body !== null && 'message' in body
            ? String((body as { message: unknown }).message)
            : exception.message;
      res.status(status).json({
        error: {
          code,
          message: msg,
          requestId,
        },
      });
      return;
    }

    // An id that is not one, as in a link that was cut off: there is nothing under it.
    const text = exception instanceof Error ? exception.message : '';
    if (/Error creating UUID|invalid input syntax for type uuid/.test(text)) {
      res.status(HttpStatus.NOT_FOUND).json({ error: { code: 'NOT_FOUND', message: 'Not found', requestId } });
      return;
    }

    logJson('error', 'Unhandled exception', {
      requestId,
      err: exception instanceof Error ? exception.message : String(exception),
    });
    void reportError(exception, {
      where: `${req?.method ?? ''} ${(req?.route as { path?: string } | undefined)?.path ?? 'unknown route'}`.trim(),
      requestId,
      tenantId: req?.session?.tenantId,
    });

    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      error: {
        code: 'INTERNAL',
        message: 'Something went wrong on our side and the change was not saved. Try again.',
        requestId,
      },
    });
  }
}

