import {
  randomCrockford,
  randomToken,
  safeEqualHash,
  safeEqualSecret,
  sha256,
} from './crypto.util';

describe('crypto.util', () => {
  it('sha256 produit un hexadécimal 64 caractères conforme au vecteur standard', () => {
    expect(sha256('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    expect(sha256('abc')).toHaveLength(64);
  });

  it('safeEqualSecret compare sans lever d’erreur même sur des longueurs différentes', () => {
    expect(safeEqualSecret('secret-value', 'secret-value')).toBe(true);
    expect(safeEqualSecret('secret-value', 'secret-valuF')).toBe(false);
    expect(safeEqualSecret('short', 'a-much-longer-secret-value')).toBe(false);
    expect(safeEqualHash(sha256('a'), sha256('a'))).toBe(true);
    expect(safeEqualHash(sha256('a'), sha256('b'))).toBe(false);
  });

  it('randomToken est URL-safe et imprévisible en pratique', () => {
    const a = randomToken(32);
    const b = randomToken(32);
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('randomCrockford n’utilise que l’alphabet Crockford (sans I, L, O, U)', () => {
    const value = randomCrockford(500);
    expect(value).toHaveLength(500);
    expect(value).toMatch(/^[0-9A-HJKMNP-TV-Z]+$/);
  });
});
