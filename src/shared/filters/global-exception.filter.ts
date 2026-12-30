import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Prisma } from '../../generated/prisma/client.js';
import { DomainException } from '../errors/domain.exception';
import { extractSqlOrPrismaCode } from '../utils/sql-error.util';

interface ErrorBody {
  statusCode: number;
  code: string;
  message: string | string[];
  details?: unknown;
  timestamp: string;
  path: string;
  requestId?: string;
}

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request & { requestId?: string }>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let body: ErrorBody;
    let extraHeaders: Record<string, string | number | string[]> | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const res = exception.getResponse();
      const getHeadersFn = (
        exception as unknown as {
          getHeaders?: () => Record<string, string | number | string[]>;
        }
      ).getHeaders;
      extraHeaders =
        typeof getHeadersFn === 'function'
          ? getHeadersFn.call(exception)
          : undefined;
      if (typeof res === 'string') {
        body = this.buildBody(status, this.defaultCodeForStatus(status), res, request);
      } else if (res && typeof res === 'object') {
        const record = res as Record<string, unknown>;
        const message = (record.message ?? exception.message) as
          | string
          | string[];
        body = {
          ...bodyFieldsWithoutInternalKeys(record),
          statusCode: status,
          code:
            typeof record.code === 'string'
              ? record.code
              : typeof record.errorCode === 'string'
                ? this.codeForAuthErrorCode(record.errorCode, status)
                : this.defaultCodeForStatus(status),
          message,
          timestamp: new Date().toISOString(),
          path: request.originalUrl?.split('?')[0] || request.url.split('?')[0],
          ...(request.requestId ? { requestId: request.requestId } : {}),
        };
      } else {
        body = this.buildBody(status, this.defaultCodeForStatus(status), exception.message, request);
      }
    } else if (exception instanceof DomainException) {
      status = exception.status;
      body = this.buildBody(status, exception.code, exception.message, request, exception.details);
    } else {
      const mapped = this.mapInfrastructureException(exception, request);
      if (mapped) {
        status = mapped.status;
        body = mapped.body;
      } else {
        body = this.buildBody(
          status,
          'INTERNAL_SERVER_ERROR',
          'Une erreur interne est survenue.',
          request,
        );
      }
    }

    if (status >= 500) {
      const err =
        exception instanceof Error
          ? exception
          : new Error('Non-Error exception thrown');
      this.logger.error(
        {
          requestId: request.requestId,
          method: request.method,
          path: request.originalUrl?.split('?')[0] || request.url,
          code: body.code,
          message: err.message,
          stack: err.stack,
        },
        `Unhandled HTTP ${status}`,
      );
    }

    if (extraHeaders) {
      for (const [key, value] of Object.entries(extraHeaders)) {
        response.setHeader(key, value);
      }
    }

    response.status(status).json(body);
  }

  private mapInfrastructureException(
    exception: unknown,
    request: Request & { requestId?: string },
  ): { status: number; body: ErrorBody } | null {
    const code = extractSqlOrPrismaCode(exception);
    const isKnownPrismaError =
      exception instanceof Prisma.PrismaClientKnownRequestError ||
      (exception as { name?: string } | null)?.name ===
        'PrismaClientKnownRequestError' ||
      code !== undefined;

    if (!isKnownPrismaError || !code) {
      return null;
    }

    const conflictCodes = ['P2002', 'P2003', 'P2004', '23505', '23503'];
    const concurrencyCodes = ['40001', '40P01', 'P2034'];
    const notFoundCodes = ['P2025'];
    const unavailableCodes = ['P1001', 'P1002', 'P2024', '57P03'];

    if (concurrencyCodes.includes(code)) {
      return {
        status: HttpStatus.CONFLICT,
        body: this.buildBody(
          HttpStatus.CONFLICT,
          'CONCURRENCY_CONFLICT',
          'Conflit de concurrence temporaire, veuillez réessayer.',
          request,
        ),
      };
    }

    if (conflictCodes.includes(code)) {
      return {
        status: HttpStatus.CONFLICT,
        body: this.buildBody(
          HttpStatus.CONFLICT,
          'RESOURCE_CONFLICT',
          'Conflit avec une ressource existante.',
          request,
        ),
      };
    }

    if (code === '23514') {
      // check_violation: keep SQL detail in server logs only, never in HTTP body.
      this.logger.warn(
        {
          requestId: request.requestId,
          path: request.originalUrl?.split('?')[0] || request.url.split('?')[0],
          sqlCode: code,
          detail:
            exception instanceof Error ? exception.message.slice(0, 500) : undefined,
        },
        'Violation de contrainte CHECK PostgreSQL (23514)',
      );
      return {
        status: HttpStatus.CONFLICT,
        body: this.buildBody(
          HttpStatus.CONFLICT,
          'BUSINESS_RULE_CONFLICT',
          'Cette opération viole une règle de cohérence métier.',
          request,
        ),
      };
    }

    if (code === '23502') {
      // not_null_violation: never leak the column name to the client.
      this.logger.warn(
        {
          requestId: request.requestId,
          sqlCode: code,
          detail:
            exception instanceof Error ? exception.message.slice(0, 500) : undefined,
        },
        'Violation de contrainte NOT NULL PostgreSQL (23502)',
      );
      return {
        status: HttpStatus.BAD_REQUEST,
        body: this.buildBody(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'Certaines informations obligatoires sont manquantes.',
          request,
        ),
      };
    }

    if (notFoundCodes.includes(code)) {
      return {
        status: HttpStatus.NOT_FOUND,
        body: this.buildBody(
          HttpStatus.NOT_FOUND,
          'RESOURCE_NOT_FOUND',
          'Ressource introuvable.',
          request,
        ),
      };
    }

    if (unavailableCodes.includes(code)) {
      return {
        status: HttpStatus.SERVICE_UNAVAILABLE,
        body: this.buildBody(
          HttpStatus.SERVICE_UNAVAILABLE,
          'DATABASE_UNAVAILABLE',
          'Base de données temporairement indisponible.',
          request,
        ),
      };
    }

    return null;
  }

  private buildBody(
    status: number,
    code: string,
    message: string | string[],
    request: Request & { requestId?: string },
    details?: unknown,
  ): ErrorBody {
    return {
      statusCode: status,
      code,
      message,
      ...(details !== undefined ? { details } : {}),
      timestamp: new Date().toISOString(),
      path: request.originalUrl?.split('?')[0] || request.url.split('?')[0],
      ...(request.requestId ? { requestId: request.requestId } : {}),
    };
  }

  private codeForAuthErrorCode(errorCode: string, status: number): string {
    switch (errorCode) {
      case 'missing_credentials':
        return 'UNAUTHORIZED';
      case 'mfa_required':
        return 'MFA_REQUIRED';
      case 'email_unverified':
        return 'EMAIL_NOT_VERIFIED';
      default:
        return this.defaultCodeForStatus(status);
    }
  }

  private defaultCodeForStatus(status: number): string {
    switch (status) {
      case 400:
        return 'VALIDATION_ERROR';
      case 401:
        return 'UNAUTHORIZED';
      case 403:
        return 'FORBIDDEN';
      case 404:
        return 'NOT_FOUND';
      case 409:
        return 'CONFLICT';
      case 429:
        return 'RATE_LIMITED';
      default:
        return status >= 500 ? 'INTERNAL_SERVER_ERROR' : 'HTTP_ERROR';
    }
  }
}

function bodyFieldsWithoutInternalKeys(
  record: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (
      !['statusCode', 'code', 'message', 'timestamp', 'path', 'stack', 'errorCode'].includes(k)
    ) {
      out[k] = v;
    }
  }
  return out;
}
