import { HttpStatus } from '@nestjs/common';
import { DomainException } from '../../../../shared/errors/domain.exception';

export class OrderNotFoundException extends DomainException {
  readonly code = 'ORDER_NOT_FOUND';
  readonly status = HttpStatus.NOT_FOUND;

  constructor(referenceOrId?: string) {
    super('Commande introuvable.', referenceOrId ? { reference: referenceOrId } : undefined);
  }
}

export class OrderAccessDeniedException extends DomainException {
  readonly code = 'ORDER_ACCESS_DENIED';
  readonly status = HttpStatus.UNAUTHORIZED;

  constructor(message = "Accès refusé à cette commande (token d'accès manquant ou invalide).") {
    super(message);
  }
}
