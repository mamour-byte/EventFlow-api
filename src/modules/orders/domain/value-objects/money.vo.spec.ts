import { Money } from './money.vo';

describe('Money VO', () => {
  it('crée un montant entier positif ou nul et normalise la devise en majuscules', () => {
    const m = Money.of(10_000, 'xof');
    expect(m.amount).toBe(10_000);
    expect(m.currency).toBe('XOF');
    expect(m.toNumber()).toBe(10_000);
    expect(Money.of(0).amount).toBe(0);
  });

  it('rejette les montants négatifs ou non entiers', () => {
    expect(() => Money.of(-1)).toThrow();
    expect(() => Money.of(10.5)).toThrow();
    expect(() => Money.of(Number.NaN)).toThrow();
  });

  it('additionne, soustrait et multiplie dans la même devise sans flottants', () => {
    const a = Money.of(10_000);
    const b = Money.of(2_500);
    expect(a.add(b).amount).toBe(12_500);
    expect(a.subtract(b).amount).toBe(7_500);
    expect(a.multiply(3).amount).toBe(30_000);
    expect(() => a.subtract(Money.of(10_001))).toThrow();
  });

  it('refuse les opérations entre devises différentes', () => {
    expect(() => Money.of(100, 'XOF').add(Money.of(100, 'USD'))).toThrow();
    expect(() => Money.of(100, 'USD').subtract(Money.of(100, 'EUR'))).toThrow();
  });
});
