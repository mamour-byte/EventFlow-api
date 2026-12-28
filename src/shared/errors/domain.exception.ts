import { HttpStatus } from '@nestjs/common';

/**
 * Base class for all business/domain exceptions.
 * The global exception filter maps them to stable HTTP responses without leaking internals.
 */
export abstract class DomainException extends Error {
  abstract readonly code: string;
  abstract readonly status: HttpStatus;

  protected constructor(
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class InsufficientStockException extends DomainException {
  readonly code = 'INSUFFICIENT_STOCK';
  readonly status = HttpStatus.CONFLICT;

  constructor(
    readonly conflicts: Array<{
      ticketTypeId: string;
      requestedQuantity: number;
      availableQuantity: number;
    }>,
  ) {
    super("Stock insuffisant pour un ou plusieurs types de billets.", {
      conflicts,
    });
  }
}

export class TicketTypeUnavailableException extends DomainException {
  readonly code = 'TICKET_TYPE_UNAVAILABLE';
  readonly status = HttpStatus.CONFLICT;

  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class EventNotPublishedException extends DomainException {
  readonly code = 'EVENT_NOT_PUBLISHED';
  readonly status = HttpStatus.CONFLICT;

  constructor(message = "Cet événement n'est pas ouvert à la vente.", details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class TicketNotValidException extends DomainException {
  readonly code = 'TICKET_NOT_VALID';
  readonly status = HttpStatus.CONFLICT;

  constructor(
    message = "Ce billet n'est plus valide (remboursé ou annulé).",
    details?: Record<string, unknown>,
  ) {
    super(message, details);
  }
}
