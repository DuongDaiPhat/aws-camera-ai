import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateCodeChallenge, generateCodeVerifier } from './pkce';

// RFC 7636 Phụ lục B
const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

describe('PKCE', () => {
  beforeEach(() => vi.stubGlobal('window', { crypto: webcrypto }));

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('tạo verifier mặc định từ 64 byte ngẫu nhiên dưới dạng Base64url không padding', () => {
    const random = vi.spyOn(webcrypto, 'getRandomValues');

    const result = generateCodeVerifier();

    expect(random).toHaveBeenCalledOnce();
    expect(random.mock.calls[0][0]).toBeInstanceOf(Uint8Array);
    expect(random.mock.calls[0][0]?.byteLength).toBe(64);
    expect(result).toMatch(/^[A-Za-z0-9_-]{86}$/);
    expect(Buffer.from(result, 'base64url')).toHaveLength(64);
  });

  it('mã hóa các byte ngẫu nhiên theo RFC với độ dài tường minh 32 thành verifier đã công bố', () => {
    const bytes = [
      116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77,
      105, 214, 191, 240, 91, 88, 5, 88, 83, 132, 141, 121,
    ];
    const random = vi.spyOn(webcrypto, 'getRandomValues').mockImplementation((target) => {
      expect(target).toBeInstanceOf(Uint8Array);
      expect(target?.byteLength).toBe(32);
      if (target instanceof Uint8Array) target.set(bytes);
      return target;
    });

    expect(generateCodeVerifier(32)).toBe(verifier);
    expect(random).toHaveBeenCalledOnce();
  });

  it('khớp với vector S256 của RFC 7636 bằng Web Crypto thật', async () => {
    await expect(generateCodeChallenge(verifier)).resolves.toBe(challenge);
  });
});
