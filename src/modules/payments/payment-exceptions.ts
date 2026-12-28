import { HttpStatus } from '@nestjs/common';
import { DomainException } from '../../shared/errors/domain.exception';

export class OrderTotalNotZeroException extends DomainException {
  readonly code = 'ORDER_TOTAL_NOT_ZERO';
  readonly status = HttpStatus.CONFLICT;

  constructor() {
    super('Cette commande a un montant non nul et doit passer par le paiement Mobile Money.');
  }
}

export class PaymentNotRefundableException extends DomainException {
  readonly code = 'PAYMENT_NOT_REFUNDABLE';
  readonly status = HttpStatus.CONFLICT;

  constructor(
    message = "Ce paiement ne peut pas être remboursé dans son état actuel.",
    details?: Record<string, unknown>,
  ) {
    super(message, details);
  }
}

export class RefundAmountExhaustedException extends DomainException {
  readonly code = 'REFUND_AMOUNT_EXHAUSTED';
  readonly status = HttpStatus.CONFLICT;

  constructor(message = 'Le montant remboursable de ce paiement est épuisé.') {
    super(message);
  }
}

export class TicketNotRefundableException extends DomainException {
  readonly code = 'TICKET_NOT_REFUNDABLE';
  readonly status = HttpStatus.CONFLICT;

  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class RefundNotFoundException extends DomainException {
  readonly code = 'REFUND_NOT_FOUND';
  readonly status = HttpStatus.NOT_FOUND;

  constructor() {
    super('Remboursement introuvable.');
  }
}
