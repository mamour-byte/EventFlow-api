import { HttpStatus } from '@nestjs/common';
import { DomainException } from '../../shared/errors/domain.exception';

export class InvalidCredentialsException extends DomainException {
  readonly code = 'INVALID_CREDENTIALS';
  readonly status = HttpStatus.UNAUTHORIZED;

  constructor(message = 'Identifiants invalides.') {
    super(message);
  }
}

export class InvalidSessionException extends DomainException {
  readonly code = 'INVALID_OR_EXPIRED_TOKEN';
  readonly status = HttpStatus.UNAUTHORIZED;

  constructor(message = 'Session invalide ou expirée.') {
    super(message);
  }
}

export class InvalidOrExpiredTokenException extends DomainException {
  readonly code = 'INVALID_OR_EXPIRED_TOKEN';
  readonly status = HttpStatus.BAD_REQUEST;

  constructor(message = 'Lien ou code de vérification invalide ou expiré.') {
    super(message);
  }
}

export class AccountSuspendedException extends DomainException {
  readonly code = 'ACCOUNT_SUSPENDED';
  readonly status = HttpStatus.FORBIDDEN;

  constructor() {
    super('Ce compte est suspendu.');
  }
}

export class EmailNotVerifiedException extends DomainException {
  readonly code = 'EMAIL_NOT_VERIFIED';
  readonly status = HttpStatus.FORBIDDEN;

  constructor() {
    super("L'adresse email doit être vérifiée avant de se connecter.");
  }
}

export class InvalidCurrentPasswordException extends DomainException {
  readonly code = 'INVALID_CURRENT_PASSWORD';
  readonly status = HttpStatus.BAD_REQUEST;

  constructor() {
    super('Le mot de passe actuel est incorrect.');
  }
}

export class CsrfForbiddenException extends DomainException {
  readonly code = 'CSRF_FORBIDDEN';
  readonly status = HttpStatus.FORBIDDEN;

  constructor() {
    super('Requête refusée : origine non autorisée (protection CSRF).');
  }
}

export class EmailAlreadyInUseUnverifiedException extends DomainException {
  readonly code = 'EMAIL_ALREADY_IN_USE_UNVERIFIED';
  readonly status = HttpStatus.CONFLICT;

  constructor() {
    super(
      'Un compte existe déjà avec cette adresse email mais son adresse Google n’est pas vérifiée. Connectez-vous avec votre mot de passe.',
    );
  }
}

export class GoogleOAuthNotConfiguredException extends DomainException {
  readonly code = 'GOOGLE_OAUTH_NOT_CONFIGURED';
  readonly status = HttpStatus.NOT_FOUND;

  constructor() {
    super('Google OAuth n’est pas configuré.');
  }
}
