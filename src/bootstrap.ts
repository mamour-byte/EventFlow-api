import { randomUUID } from 'node:crypto';
import { StandardSchemaValidationPipe } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { getAppOptions } from './config/app.config';
import type { Env } from './config/env.validation';

const REQUEST_ID_PATTERN = /^[\w.-]{1,128}$/;

/**
 * Shared HTTP hardening for both main.ts and e2e/integration tests.
 * Requires NestFactory.create(..., { rawBody: true }).
 */
export function configureApp(app: NestExpressApplication): void {
  const config = app.get(ConfigService) as ConfigService<Env, true>;
  const options = getAppOptions(config);

  app.set('trust proxy', options.trustProxy);

  app.use(
    (req: Request, res: Response, next: NextFunction): void => {
      const incoming = req.headers['x-request-id'];
      const headerValue = Array.isArray(incoming) ? incoming[0] : incoming;
      const requestId =
        headerValue && REQUEST_ID_PATTERN.test(headerValue)
          ? headerValue
          : randomUUID();
      (req as Request & { requestId?: string }).requestId = requestId;
      res.setHeader('x-request-id', requestId);
      next();
    },
  );

  app.use(
    helmet({
      contentSecurityPolicy: options.isProduction ? undefined : false,
      crossOriginResourcePolicy: { policy: 'same-site' },
    }),
  );

  app.enableCors({
    origin: options.corsOrigins,
    credentials: true,
    exposedHeaders: ['x-request-id'],
  });

  // rawBody is read automatically by Nest from NestFactory.create(..., { rawBody: true }).
  app.useBodyParser('json', { limit: '100kb' });

  app.setGlobalPrefix('api/v1', {
    exclude: ['health', 'ready'],
  });

  app.useGlobalPipes(
    new StandardSchemaValidationPipe({
      transform: true,
      maxErrorMessagesLength: 2_000,
    }),
  );
}
