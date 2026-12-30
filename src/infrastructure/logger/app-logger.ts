import { ConsoleLogger } from '@nestjs/common';
import type { LogLevel } from '@nestjs/common';

const REDACTED_PATHS = [
  'password',
  'currentPassword',
  'newPassword',
  'passwordHash',
  'token',
  'accessToken',
  'refreshToken',
  'accessTokenHash',
  'tokenHash',
  'qrToken',
  'qrTokenHash',
  'secret',
  'secretKey',
  'x-secret-key',
  'x-api-key',
  'apiKey',
  'authorization',
  'headers.authorization',
  'headers.x-api-key',
  'headers.x-secret-key',
  'headers.cookie',
  'body.BICTORY_API_KEY',
];

export function createAppLogger(nodeEnv: string): ConsoleLogger {
  return new ConsoleLogger({
    json: nodeEnv !== 'test',
    colors: nodeEnv === 'development',
    logLevels: (nodeEnv === 'test'
      ? ['error', 'warn']
      : ['log', 'warn', 'error', 'debug']) as LogLevel[],
    redact: REDACTED_PATHS,
  });
}
