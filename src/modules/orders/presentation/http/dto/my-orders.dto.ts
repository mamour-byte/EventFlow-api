import { z } from 'zod';

export const listMyOrdersQuerySchema = z.strictObject({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
export type ListMyOrdersQueryDto = z.infer<typeof listMyOrdersQuerySchema>;

export interface MyOrderSummaryDto {
  reference: string;
  status: string;
  eventId: string;
  buyerName: string;
  buyerEmail: string;
  currency: string;
  subtotalAmount: number;
  discountAmount: number;
  commissionAmount: number;
  feeAmount: number;
  totalAmount: number;
  expiresAt: string;
  paidAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
}

export interface MyOrdersListResponseDto {
  items: MyOrderSummaryDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}
