import { HttpStatus } from '@nestjs/common';
import { DomainException } from '../../../../shared/errors/domain.exception';

export class TicketSalesNotStartedException extends DomainException {
  readonly code = 'TICKET_SALES_NOT_STARTED';
  readonly status = HttpStatus.CONFLICT;

  constructor(ticketTypeId: string, ticketName: string) {
    super(`La vente des billets "${ticketName}" n'a pas encore commencé.`, {
      ticketTypeId,
    });
  }
}

export class TicketSalesEndedException extends DomainException {
  readonly code = 'TICKET_SALES_ENDED';
  readonly status = HttpStatus.CONFLICT;

  constructor(ticketTypeId: string, ticketName: string) {
    super(`La vente des billets "${ticketName}" est terminée.`, {
      ticketTypeId,
    });
  }
}

export class EventAlreadyEndedException extends DomainException {
  readonly code = 'EVENT_ALREADY_ENDED';
  readonly status = HttpStatus.CONFLICT;

  constructor() {
    super("Cet événement est déjà terminé, la vente de billets est close.");
  }
}

export class EventNotPublicException extends DomainException {
  readonly code = 'EVENT_NOT_PUBLIC';
  readonly status = HttpStatus.CONFLICT;

  constructor() {
    super("Cet événement est privé et n'est pas ouvert à la vente publique.");
  }
}

export class PromoCodeUnavailableException extends DomainException {
  readonly code = 'PROMO_CODE_UNAVAILABLE';
  readonly status = HttpStatus.CONFLICT;

  constructor(message = 'Code promotionnel invalide, expiré ou épuisé.') {
    super(message);
  }
}
