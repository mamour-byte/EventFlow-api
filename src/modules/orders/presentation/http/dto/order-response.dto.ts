export interface OrderItemResponseDto {
  ticketTypeId: string;
  ticketName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
}

export interface OrderPaymentSummaryDto {
  id: string;
  status: string;
  method: string | null;
  amount: number;
  currency: string;
  providerTransactionId: string | null;
  checkoutUrl: string | null;
  instructions: string | null;
  createdAt: string;
}

export interface OrderTicketSummaryDto {
  publicCode: string;
  status: string;
  ticketName: string | null;
}

export interface OrderResponseDto {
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
  items: OrderItemResponseDto[];
  payments: OrderPaymentSummaryDto[];
  tickets: OrderTicketSummaryDto[];
  /** Returned only at creation and idempotent replay; never stored in clear text. */
  accessToken?: string;
}
