export class Money {
  private constructor(
    readonly amount: number,
    readonly currency: string,
  ) {}

  static of(amount: number, currency = 'XOF'): Money {
    if (!Number.isInteger(amount) || amount < 0) {
      throw new Error(`Montant monétaire invalide (entier >= 0 attendu): ${amount}`);
    }
    return new Money(amount, currency.toUpperCase());
  }

  add(other: Money): Money {
    this.assertSameCurrency(other);
    return new Money(this.amount + other.amount, this.currency);
  }

  subtract(other: Money): Money {
    this.assertSameCurrency(other);
    if (other.amount > this.amount) {
      throw new Error('Le résultat d\'une soustraction monétaire ne peut être négatif.');
    }
    return new Money(this.amount - other.amount, this.currency);
  }

  multiply(quantity: number): Money {
    if (!Number.isInteger(quantity) || quantity < 0) {
      throw new Error(`Quantité invalide: ${quantity}`);
    }
    return new Money(this.amount * quantity, this.currency);
  }

  toNumber(): number {
    return this.amount;
  }

  private assertSameCurrency(other: Money): void {
    if (this.currency !== other.currency) {
      throw new Error(`Devises incompatibles: ${this.currency} vs ${other.currency}`);
    }
  }
}
