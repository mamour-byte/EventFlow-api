import { z } from 'zod';

export const paymentMethodSchema = z.enum(['WAVE', 'ORANGE_MONEY', 'FREE_MONEY']);

export const createOrderSchema = z.strictObject({
  eventId: z.string().uuid(),
  items: z
    .array(
      z.strictObject({
        ticketTypeId: z.string().uuid(),
        quantity: z.number().int().min(1).max(100),
      }),
    )
    .min(1)
    .max(20),
  buyerName: z.string().trim().min(2).max(180),
  buyerEmail: z.string().trim().email().max(320),
  buyerPhone: z.string().trim().max(30).optional(),
  method: paymentMethodSchema,
  promoCode: z.string().trim().max(40).optional(),
});

export type CreateOrderDto = z.infer<typeof createOrderSchema>;

export const paymentInitiationSchema = z.strictObject({
  method: paymentMethodSchema,
});

export type PaymentInitiationDto = z.infer<typeof paymentInitiationSchema>;
