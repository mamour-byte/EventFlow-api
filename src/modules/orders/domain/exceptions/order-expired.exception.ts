import { HttpStatus } from '@nestjs/common';
import { DomainException } from '../../../../shared/errors/domain.exception';

export class OrderExpiredException extends DomainException {
  readonly code = 'ORDER_EXPIRED';
  readonly status = HttpStatus.CONFLICT;

  constructor(message = 'Le délai de paiement de cette commande est dépassé.') {
    super(message);
  }
}

export class OrderNotPayableException extends DomainException {
  readonly code = 'ORDER_NOT_PAYABLE';
  readonly status = HttpStatus.CONFLICT;

  constructor(message: string, details?: Record<string, unknown>) {
    super(message, details);
  }
}

export class OrderCannotBeCancelledException extends DomainException {
  readonly code = 'ORDER_CANNOT_BE_CANCELLED';
  readonly status = HttpStatus.CONFLICT;

  constructor(message = 'Cette commande ne peut plus être annulée.', details?: Record<string, unknown>) {
    super(message, details);
  }
}
