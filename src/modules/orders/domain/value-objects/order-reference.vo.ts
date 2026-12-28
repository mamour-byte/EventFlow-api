import { randomCrockford } from '../../../../shared/utils/crypto.util';

const REFERENCE_PATTERN = /^EF-[0-9A-HJKMNP-TV-Z]{10}$/;

export class OrderReference {
  private constructor(readonly value: string) {}

  static generate(): OrderReference {
    return new OrderReference(`EF-${randomCrockford(10)}`);
  }

  static of(value: string): OrderReference {
    if (!REFERENCE_PATTERN.test(value)) {
      throw new Error(`Référence de commande invalide: ${value}`);
    }
    return new OrderReference(value);
  }

  toString(): string {
    return this.value;
  }
}
