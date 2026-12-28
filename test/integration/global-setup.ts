import { execSync } from 'node:child_process';
import { Client } from 'pg';
import { resolveTestDatabaseUrl } from './test-env.util';

/**
 * Jest globalSetup runs in its OWN Node process (separate from setupFiles).
 * - Targets ONLY eventflow_test.
 * - Recreates schema public cleanly and runs `prisma migrate deploy`.
 */
export default async function globalSetup(): Promise<void> {
  const testDbUrl = resolveTestDatabaseUrl();
  const targetUrl = new URL(testDbUrl);
  if (targetUrl.pathname !== '/eventflow_test') {
    throw new Error(
      `Sécurité: globalSetup ne doit cibler que /eventflow_test (reçu ${targetUrl.pathname}).`,
    );
  }

  const adminUrl = new URL(testDbUrl);
  adminUrl.pathname = '/postgres';

  const admin = new Client({ connectionString: adminUrl.toString() });
  await admin.connect();
  try {
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'eventflow_test' AND pid <> pg_backend_pid()`,
    );
  } finally {
    await admin.end();
  }

  const testClient = new Client({ connectionString: testDbUrl });
  await testClient.connect();
  try {
    await testClient.query('DROP SCHEMA IF EXISTS public CASCADE');
    await testClient.query('CREATE SCHEMA public');
  } finally {
    await testClient.end();
  }

  execSync('npx prisma migrate deploy', {
    env: { ...process.env, DATABASE_URL: testDbUrl },
    stdio: 'inherit',
    shell: process.platform === 'win32' ? 'cmd.exe' : '/bin/sh',
  });
}
