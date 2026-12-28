import { OrderReference } from './order-reference.vo';

describe('OrderReference VO', () => {
  it('génère des références au format EF-XXXXXXXXXX en alphabet Crockford', () => {
    for (let i = 0; i < 50; i++) {
      const ref = OrderReference.generate();
      expect(ref.value).toMatch(/^EF-[0-9A-HJKMNP-TV-Z]{10}$/);
      expect(ref.toString()).toBe(ref.value);
      expect(OrderReference.of(ref.value).value).toBe(ref.value);
    }
  });

  it('rejette les références invalides (longueur, préfixe, caractères ambigus)', () => {
    expect(() => OrderReference.of('EF-123')).toThrow();
    expect(() => OrderReference.of('XX-0123456789')).toThrow();
    expect(() => OrderReference.of('ef-0123456789')).toThrow();
    expect(() => OrderReference.of('EF-012345678I')).toThrow(); // 'I' excluded
    expect(() => OrderReference.of('EF-012345678U')).toThrow(); // 'U' excluded
  });
});
