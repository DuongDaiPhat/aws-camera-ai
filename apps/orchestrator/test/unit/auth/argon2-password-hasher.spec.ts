import { hash } from 'argon2';
import { Argon2PasswordHasher } from '../../../src/auth/argon2-password-hasher';

describe('Argon2PasswordHasher', () => {
  it('UT-ORCH-AUTH-001 xác minh đúng mật khẩu gốc và từ chối mật khẩu sai với Argon2id', async () => {
    const password = 'P@ssword2026!';
    const encoded = await hash(password, { memoryCost: 1024, timeCost: 2, parallelism: 1 });
    const hasher = new Argon2PasswordHasher();

    expect(encoded).toMatch(/^\$argon2id\$/);
    await expect(hasher.verify(encoded, password)).resolves.toBe(true);
    await expect(hasher.verify(encoded, 'other-test-password')).resolves.toBe(false);
  });
});
