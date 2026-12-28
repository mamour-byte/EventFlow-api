import type { Server } from 'node:http';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { configureApp } from './bootstrap';
import { getAppOptions } from './config/app.config';
import type { Env } from './config/env.validation';
import { createAppLogger } from './infrastructure/logger/app-logger';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    logger: createAppLogger(process.env.NODE_ENV ?? 'development'),
  });

  const config = app.get(ConfigService) as ConfigService<Env, true>;
  const options = getAppOptions(config);

  configureApp(app);
  app.enableShutdownHooks();

  if (options.swaggerEnabled || !options.isProduction) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('EventFlow API')
      .setDescription('API de billetterie EventFlow (Sénégal)')
      .setVersion('1.0.0')
      .addBearerAuth()
      .addApiKey({ type: 'apiKey', in: 'header', name: 'x-order-access-token' }, 'order-access-token')
      .build();
    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup('docs', app, document, {
      useGlobalPrefix: false,
      raw: ['json'],
    });
  }

  await app.listen(options.port, '0.0.0.0');

  const httpServer = app.getHttpServer() as Server;
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;

  new Logger('Bootstrap').log(
    `EventFlow API listening on port ${options.port} (env: ${options.nodeEnv})`,
  );
}

bootstrap().catch((error: unknown) => {
  console.error('Fatal bootstrap error:', error);
  process.exit(1);
});
