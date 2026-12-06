import { afterEach, expect, it, vi } from 'vitest';
import { getAuthConfig } from './auth-config';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it('fetches the current auth provider without caching', async () => {
  vi.stubEnv('NEXT_PUBLIC_API_BASE_URL', 'https://api.example.test/v1');
  const cognito = {
    provider: 'cognito',
    cognito: {
      authority: 'https://issuer.invalid/pool',
      clientId: 'test-client',
      domain: 'https://login.invalid',
      scope: 'openid',
    },
  };
  const fetchMock = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ provider: 'jwt' }))
    .mockResolvedValueOnce(Response.json(cognito));
  vi.stubGlobal('fetch', fetchMock);
  await expect(getAuthConfig()).resolves.toEqual({ provider: 'jwt' });
  await expect(getAuthConfig()).resolves.toEqual(cognito);
  expect(fetchMock.mock.calls).toEqual([
    ['https://api.example.test/v1/auth/config', { cache: 'no-store' }],
    ['https://api.example.test/v1/auth/config', { cache: 'no-store' }],
  ]);
});

it('rejects a failed request or unsupported provider rather than implicitly selecting local auth', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ provider: 'unsupported' })),
  );
  await expect(getAuthConfig()).rejects.toThrow('Không tải được cấu hình đăng nhập');
  await expect(getAuthConfig()).rejects.toThrow('Chế độ đăng nhập không hợp lệ');
});
