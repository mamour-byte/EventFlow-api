import { validateEnv } from './env.validation';

const DB_PASSWORD_SENTINEL = 'SuperSecretDbPassword_987654';
const WEBHOOK_SECRET_SENTINEL = 'WebhookSecret0123456789abcdef0123456789abcdef';

function baseRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    NODE_ENV: 'development',
    DATABASE_URL: `postgresql://postgres:${DB_PASSWORD_SENTINEL}@localhost:5432/eventflow_db`,
    BICTORY_WEBHOOK_SECRET: WEBHOOK_SECRET_SENTINEL,
    APP_URL: 'https://api.eventflow.sn',
    CORS_ORIGINS: 'https://app.eventflow.sn, https://eventflow.sn',
    ...overrides,
  };
}

describe('validateEnv', () => {
  it('accepte une configuration de développement valide avec PAYMENT_DRIVER=fake', () => {
    const env = validateEnv(baseRaw({ PAYMENT_DRIVER: 'fake' }));
    expect(env.PAYMENT_DRIVER).toBe('fake');
    expect(env.PORT).toBe(3000);
    expect(env.CORS_ORIGINS).toEqual([
      'https://app.eventflow.sn',
      'https://eventflow.sn',
    ]);
    expect(env.THROTTLE_ENABLED).toBe(true);
  });

  it('convertit les booléens et strippe les variables inconnues de process.env', () => {
    const env = validateEnv(
      baseRaw({
        THROTTLE_ENABLED: 'false',
        OUTBOX_WORKER_ENABLED: 'false',
        SWAGGER_ENABLED: 'false',
        UNRELATED_SYSTEM_VAR: 'should-not-leak-into-config',
      }),
    );
    expect(env.THROTTLE_ENABLED).toBe(false);
    expect(env.OUTBOX_WORKER_ENABLED).toBe(false);
    expect(env.SWAGGER_ENABLED).toBe(false);
    expect(
      Object.prototype.hasOwnProperty.call(env, 'UNRELATED_SYSTEM_VAR'),
    ).toBe(false);
  });

  it('refuse PAYMENT_DRIVER=fake en production', () => {
    expect(() =>
      validateEnv(
        baseRaw({
          NODE_ENV: 'production',
          PAYMENT_DRIVER: 'fake',
          BICTORY_API_KEY: 'live-api-key',
        }),
      ),
    ).toThrow(/PAYMENT_DRIVER/);
  });

  it('refuse en production CORS http, wildcard CORS et APP_URL non-https', () => {
    const prodBase = {
      NODE_ENV: 'production',
      PAYMENT_DRIVER: 'bictorys',
      BICTORY_API_KEY: 'bictorys-api-key-value',
    };

    expect(() =>
      validateEnv(
        baseRaw({ ...prodBase, CORS_ORIGINS: 'http://app.eventflow.sn' }),
      ),
    ).toThrow(/CORS_ORIGINS/);

    expect(() =>
      validateEnv(
        baseRaw({ ...prodBase, CORS_ORIGINS: 'https://*.eventflow.sn' }),
      ),
    ).toThrow(/CORS_ORIGINS/);

    expect(() =>
      validateEnv(
        baseRaw({ ...prodBase, APP_URL: 'http://api.eventflow.sn' }),
      ),
    ).toThrow(/APP_URL/);

    const validProd = validateEnv(baseRaw(prodBase));
    expect(validProd.NODE_ENV).toBe('production');
    expect(validProd.PAYMENT_DRIVER).toBe('bictorys');
  });

  it('exige BICTORY_API_KEY lorsque PAYMENT_DRIVER=bictorys', () => {
    expect(() =>
      validateEnv(baseRaw({ PAYMENT_DRIVER: 'bictorys', BICTORY_API_KEY: '  ' })),
    ).toThrow(/BICTORY_API_KEY/);
  });

  it('ne fuit jamais la valeur des secrets ou mots de passe dans les erreurs de validation', () => {
    try {
      validateEnv(
        baseRaw({
          BICTORY_WEBHOOK_SECRET: 'short',
          PORT: 'not-a-port',
        }),
      );
      throw new Error('validateEnv aurait dû échouer');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toContain('BICTORY_WEBHOOK_SECRET');
      expect(message).not.toContain(DB_PASSWORD_SENTINEL);
      expect(message).not.toContain(WEBHOOK_SECRET_SENTINEL);
      expect(message).not.toContain('short');
    }
  });
});
