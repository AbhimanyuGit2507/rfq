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

/** What the database refused because of what was sent, which is not a fault on our side. */
function refusedByDatabase(exception: unknown): { status: HttpStatus; code: ApiErrorCode; message: string } | null {
  const { code, message = '' } = (exception ?? {}) as { code?: string; message?: string };
  if (code === 'P2002') return { status: HttpStatus.CONFLICT, code: 'VERSION_CONFLICT', message: 'This is already there. Reload the page to see it.' };
  if (code === 'P2025' || code === 'P2003') return { status: HttpStatus.NOT_FOUND, code: 'NOT_FOUND', message: 'This is not there any more. Reload the page.' };
  if (code === 'P2020' || /numeric field overflow|out of range for type/.test(message)) {
    return { status: HttpStatus.BAD_REQUEST, code: 'VALIDATION_FAILED', message: 'One of the numbers is too large' };
  }
  return null;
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
                  : status >= 500
                    ? 'INTERNAL'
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

    const refused = refusedByDatabase(exception);
    if (refused) {
      logJson('warn', 'Refused by the database', { requestId, err: text });
      res.status(refused.status).json({ error: { code: refused.code, message: refused.message, requestId } });
      return;
    }

    const where = `${req?.method ?? ''} ${(req?.route as { path?: string } | undefined)?.path ?? 'unknown route'}`.trim();
    logJson('error', 'Unhandled exception', {
      requestId,
      where,
      tenantId: req?.session?.tenantId,
      err: exception instanceof Error ? exception.message : String(exception),
      stack: exception instanceof Error ? exception.stack?.split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 12).map((l) => l.trim()) : undefined,
    });
    void reportError(exception, {
      where,
      requestId,
      tenantId: req?.session?.tenantId,
    });

    // Redis is away for a moment. What was sent is asked for again under the same id, so nothing doubles.
    if (text === 'Command timed out') {
      res.status(HttpStatus.SERVICE_UNAVAILABLE).json({ error: { code: 'INTERNAL', message: 'This could not be finished. Try again in a minute.', requestId } });
      return;
    }

    res.status(HttpStatus.INTERNAL_SERVER_ERROR).json({
      error: {
        code: 'INTERNAL',
        message: 'Something went wrong on our side and the change was not saved. Try again.',
        requestId,
      },
    });
  }
}

