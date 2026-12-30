import { Injectable } from '@nestjs/common';
import { PasswordHasher } from '@nestjs/authentication';

/**
 * Thin wrapper around @nestjs/authentication's scrypt PasswordHasher.
 * Injects the global PasswordHasher token so tests can override it with a
 * cheaper cost (logN: 10) without changing production defaults (logN: 17).
 */
@Injectable()
export class AuthPasswordService {
  constructor(private readonly hasher: PasswordHasher) {}

  hash(password: string): Promise<string> {
    return this.hasher.hash(password);
  }

  /** Always call with `null`/`undefined` for unknown emails (dummy-hash timing defense). */
  verify(
    password: string,
    encoded: string | null | undefined,
  ): Promise<boolean> {
    return this.hasher.verify(password, encoded);
  }
}
