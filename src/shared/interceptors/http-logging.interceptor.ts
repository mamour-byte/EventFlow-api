import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';

@Injectable()
export class HttpLoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    const http = context.switchToHttp();
    const req = http.getRequest<Request & { requestId?: string }>();
    const res = http.getResponse<Response>();
    const start = Date.now();
    // Never log query strings (can carry emails/tokens)
    const path = (req.originalUrl || req.url).split('?')[0];

    return next.handle().pipe(
      tap({
        next: () => {
          this.write(req, path, res.statusCode, Date.now() - start);
        },
        error: () => {
          this.write(req, path, res.statusCode || 500, Date.now() - start);
        },
      }),
    );
  }

  private write(
    req: Request & { requestId?: string },
    path: string,
    statusCode: number,
    durationMs: number,
  ): void {
    if (path === '/health') return;
    const payload = {
      method: req.method,
      path,
      statusCode,
      durationMs,
      ...(req.requestId ? { requestId: req.requestId } : {}),
    };
    if (statusCode >= 500) {
      this.logger.error(payload);
    } else {
      this.logger.log(payload);
    }
  }
}
