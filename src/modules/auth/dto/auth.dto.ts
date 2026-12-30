import { z } from 'zod';

export const passwordSchema = z
  .string()
  .min(12, 'Le mot de passe doit contenir au moins 12 caractères.')
  .max(128, 'Le mot de passe ne peut pas dépasser 128 caractères.')
  .refine(
    (value) => /[A-Za-z]/.test(value) && /[0-9]/.test(value),
    'Le mot de passe doit contenir au moins une lettre et un chiffre.',
  );

export const registerSchema = z.strictObject({
  email: z
    .string()
    .trim()
    .email()
    .max(320)
    .transform((value) => value.toLowerCase()),
  password: passwordSchema,
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
  phone: z.string().trim().max(30).optional(),
});
export type RegisterDto = z.infer<typeof registerSchema>;

export const verifyEmailSchema = z.strictObject({
  token: z.string().min(1).max(512),
});
export type VerifyEmailDto = z.infer<typeof verifyEmailSchema>;

export const loginSchema = z.strictObject({
  email: z
    .string()
    .trim()
    .email()
    .max(320)
    .transform((value) => value.toLowerCase()),
  // 1..128 so short/wrong passwords yield 401 INVALID_CREDENTIALS, not 400.
  password: z.string().min(1).max(128),
});
export type LoginDto = z.infer<typeof loginSchema>;

export const refreshSchema = z
  .strictObject({
    token: z.string().min(1).max(512).optional(),
    accessToken: z.string().min(1).max(512).optional(),
  })
  .default({});
export type RefreshDto = z.infer<typeof refreshSchema>;

export const forgotPasswordSchema = z.strictObject({
  email: z
    .string()
    .trim()
    .email()
    .max(320)
    .transform((value) => value.toLowerCase()),
});
export type ForgotPasswordDto = z.infer<typeof forgotPasswordSchema>;

export const resetPasswordSchema = z.strictObject({
  token: z.string().min(1).max(512),
  newPassword: passwordSchema,
});
export type ResetPasswordDto = z.infer<typeof resetPasswordSchema>;

export const updateProfileSchema = z.strictObject({
  firstName: z.string().trim().max(100).nullable().optional(),
  lastName: z.string().trim().max(100).nullable().optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  avatarUrl: z.string().trim().max(2048).nullable().optional(),
});
export type UpdateProfileDto = z.infer<typeof updateProfileSchema>;

export const changePasswordSchema = z.strictObject({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema,
});
export type ChangePasswordDto = z.infer<typeof changePasswordSchema>;

export const googleAuthQuerySchema = z.strictObject({
  redirectTo: z.string().trim().max(2048).optional(),
});
export type GoogleAuthQueryDto = z.infer<typeof googleAuthQuerySchema>;

export const googleExchangeSchema = z.strictObject({
  code: z.string().min(1).max(512),
});
export type GoogleExchangeDto = z.infer<typeof googleExchangeSchema>;
