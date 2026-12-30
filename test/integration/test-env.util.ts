import { mkdtempSync, rmSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import dotenv from 'dotenv';

export const TEST_WEBHOOK_SECRET =
  'test-webhook-secret-0123456789abcdef0123456789abcdef';

/**
 * Computes the dedicated eventflow_test DATABASE_URL from local .env credentials.
 * Never touches eventflow_db.
 */
export function resolveTestDatabaseUrl(): string {
  dotenv.config({
    path: path.resolve(process.cwd(), '.env'),
    override: false,
    quiet: true,
  });
  const baseUrl = process.env.DATABASE_URL;
  if (!baseUrl) {
    throw new Error(
      'DATABASE_URL introuvable (fichier .env requis) pour construire eventflow_test.',
    );
  }
  const u = new URL(baseUrl);
  u.pathname = '/eventflow_test';
  if (u.pathname !== '/eventflow_test') {
    throw new Error('Refus de sécurité: la base cible doit être eventflow_test.');
  }
  return u.toString();
}

/**
 * Applies isolated environment variables for test workers (setupFiles).
 * Returns the temporary STORAGE_DIR for this test process.
 */
export function applyTestEnv(): string {
  const testDbUrl = resolveTestDatabaseUrl();
  process.env.DATABASE_URL = testDbUrl;
  process.env.NODE_ENV = 'test';
  process.env.THROTTLE_ENABLED = 'false';
  process.env.OUTBOX_WORKER_ENABLED = 'false';
  process.env.PAYMENT_DRIVER = 'fake';
  process.env.BICTORY_WEBHOOK_SECRET = TEST_WEBHOOK_SECRET;
  delete process.env.ORDER_ACCESS_TOKEN_SECRET;
  delete process.env.AUTH_TOKEN_SECRET;
  process.env.SWAGGER_ENABLED = 'false';

  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'eventflow-test-'));
  process.env.STORAGE_DIR = tempDir;

  process.once('exit', () => {
    try {
      rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup at exit.
    }
  });

  return tempDir;
}
