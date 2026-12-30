import { z } from 'zod';

const isUrl = (value: string): boolean => URL.canParse(value);

export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'test', 'production'])
      .default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    APP_URL: z
      .string()
      .min(1)
      .default('http://localhost:3000')
      .refine(isUrl, 'APP_URL doit être une URL valide'),
    APP_PUBLIC_URL: z
      .string()
      .min(1)
      .refine(isUrl, 'APP_PUBLIC_URL doit être une URL valide')
      .optional(),
    CORS_ORIGINS: z
      .string()
      .default('http://localhost:3000')
      .transform((value) =>
        value
          .split(',')
          .map((origin) => origin.trim())
          .filter(Boolean),
      ),
    TRUST_PROXY: z.coerce.number().int().min(0).max(2).default(1),
    DATABASE_URL: z
      .string()
      .min(1, 'DATABASE_URL est requis')
      .refine(
        (value) =>
          value.startsWith('postgresql://') || value.startsWith('postgres://'),
        'DATABASE_URL doit être une URL postgresql:// ou postgres://',
      ),
    REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
    THROTTLE_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    THROTTLE_LIMIT: z.coerce.number().int().positive().default(100),
    THROTTLE_TTL: z.coerce.number().int().positive().default(60_000),
    AUTH_SESSION_TTL_DAYS: z.coerce
      .number()
      .int()
      .positive()
      .max(365)
      .default(7),
    // Optional override in hours; when set it takes precedence over AUTH_SESSION_TTL_DAYS.
    AUTH_SESSION_TTL_HOURS: z.coerce.number().int().positive().optional(),
    // Optional HMAC-SHA256 pepper for AuthToken hashes (>= 32 chars).
    AUTH_TOKEN_SECRET: z.string().min(32).optional(),
    GOOGLE_CLIENT_ID: z.string().trim().min(1).optional(),
    GOOGLE_CLIENT_SECRET: z.string().trim().min(1).optional(),
    GOOGLE_OAUTH_REDIRECT_URI: z
      .string()
      .trim()
      .min(1)
      .refine(isUrl, 'GOOGLE_OAUTH_REDIRECT_URI doit être une URL valide')
      .optional(),
    ORDER_EXPIRATION_MINUTES: z.coerce
      .number()
      .int()
      .positive()
      .max(1_440)
      .default(15),
    ORDER_ACCESS_TOKEN_SECRET: z.string().min(32).optional(),
    PAYMENT_DRIVER: z.enum(['fake', 'bictorys']).default('fake'),
    BICTORY_BASE_URL: z
      .string()
      .default('https://api.test.bictorys.com/pay/v1')
      .refine(isUrl, 'BICTORY_BASE_URL doit être une URL valide'),
    BICTORY_API_KEY: z.string().default(''),
    BICTORY_WEBHOOK_SECRET: z
      .string()
      .min(32, 'BICTORY_WEBHOOK_SECRET doit contenir au moins 32 caractères'),
    STORAGE_DIR: z.string().min(1).default('./storage'),
    OUTBOX_WORKER_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
    SWAGGER_ENABLED: z
      .enum(['true', 'false'])
      .default('true')
      .transform((value) => value === 'true'),
  })
  .superRefine((env, ctx) => {
    if (env.PAYMENT_DRIVER === 'bictorys' && env.BICTORY_API_KEY.trim() === '') {
      ctx.addIssue({
        code: 'custom',
        path: ['BICTORY_API_KEY'],
        message: 'BICTORY_API_KEY est requis lorsque PAYMENT_DRIVER=bictorys',
      });
    }

    const googleFields = [
      ['GOOGLE_CLIENT_ID', env.GOOGLE_CLIENT_ID],
      ['GOOGLE_CLIENT_SECRET', env.GOOGLE_CLIENT_SECRET],
      ['GOOGLE_OAUTH_REDIRECT_URI', env.GOOGLE_OAUTH_REDIRECT_URI],
    ] as const;
    const googleSet = googleFields.filter(([, value]) => value !== undefined);
    if (googleSet.length > 0 && googleSet.length < googleFields.length) {
      for (const [key, value] of googleFields) {
        if (value === undefined) {
          ctx.addIssue({
            code: 'custom',
            path: [key],
            message:
              'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET et GOOGLE_OAUTH_REDIRECT_URI doivent être définis ensemble',
          });
        }
      }
    }

    if (env.NODE_ENV === 'production') {
      if (env.PAYMENT_DRIVER === 'fake') {
        ctx.addIssue({
          code: 'custom',
          path: ['PAYMENT_DRIVER'],
          message: 'PAYMENT_DRIVER=fake est interdit en production',
        });
      }
      if (
        env.CORS_ORIGINS.length === 0 ||
        env.CORS_ORIGINS.some((origin) => origin.includes('*') || !origin.startsWith('https://'))
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['CORS_ORIGINS'],
          message: 'CORS_ORIGINS doit contenir uniquement des origines https:// explicites en production',
        });
      }
      if (!env.APP_URL.startsWith('https://')) {
        ctx.addIssue({
          code: 'custom',
          path: ['APP_URL'],
          message: 'APP_URL doit être en https:// en production',
        });
      }
      if (
        env.APP_PUBLIC_URL !== undefined &&
        !env.APP_PUBLIC_URL.startsWith('https://')
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['APP_PUBLIC_URL'],
          message: 'APP_PUBLIC_URL doit être en https:// en production',
        });
      }
      if (
        env.GOOGLE_OAUTH_REDIRECT_URI !== undefined &&
        !env.GOOGLE_OAUTH_REDIRECT_URI.startsWith('https://')
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['GOOGLE_OAUTH_REDIRECT_URI'],
          message: 'GOOGLE_OAUTH_REDIRECT_URI doit être en https:// en production',
        });
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

/**
 * Validates environment variables at startup. Never leaks secret values in error messages.
 * Returns only the typed schema keys (unknown process.env keys are stripped from internal config).
 */
export function validateEnv(raw: Record<string, unknown>): Env {
  const result = envSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `- ${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Configuration environnement invalide:\n${details}`);
  }
  return result.data;
}
