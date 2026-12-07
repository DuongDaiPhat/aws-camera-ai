// @vitest-environment jsdom
import { UserManager, type User } from 'oidc-client-ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getAuthConfig, type AuthConfig } from './auth-config';
import { startCognitoLogin } from './cognito-login';
import { completeCognitoLogin, getCognitoManager, refreshCognitoToken } from './cognito-session';

vi.mock('./auth-config', () => ({ getAuthConfig: vi.fn() }));

const config = {
  provider: 'cognito',
  cognito: {
    authority: 'https://issuer.invalid/pool',
    clientId: 'test-client',
    domain: 'https://login.invalid',
    scope: 'openid email profile',
  },
} satisfies AuthConfig;

afterEach(() => {
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

it('uses PKCE authorization code and scopes the OIDC manager to issuer and app client', async () => {
  const manager = await getCognitoManager(config);
  expect(manager.settings).toMatchObject({
    authority: 'https://issuer.invalid/pool',
    client_id: 'test-client',
    redirect_uri: `${location.origin}/auth/callback`,
    response_type: 'code',
    disablePKCE: false,
    automaticSilentRenew: false,
  });
  expect(await getCognitoManager(config)).toBe(manager);
  expect(
    await getCognitoManager({
      ...config,
      cognito: { ...config.cognito, clientId: 'other-client' },
    }),
  ).not.toBe(manager);
  await expect(getCognitoManager({ provider: 'jwt' })).rejects.toThrow(
    'Ứng dụng không dùng Cognito',
  );
});

it('sends a fresh nonce on each managed-login redirect', async () => {
  vi.mocked(getAuthConfig).mockResolvedValue(config);
  const redirect = vi.spyOn(UserManager.prototype, 'signinRedirect').mockResolvedValue(undefined);
  await startCognitoLogin();
  await startCognitoLogin();
  expect(redirect).toHaveBeenCalledTimes(2);
  const first = redirect.mock.calls[0][0]?.nonce;
  const second = redirect.mock.calls[1][0]?.nonce;
  expect(first).toMatch(/^[0-9a-f-]{36}$/);
  expect(second).toMatch(/^[0-9a-f-]{36}$/);
  expect(second).not.toBe(first);
});

it('shares one callback exchange per URL and lets a new callback proceed after rejection', async () => {
  vi.mocked(getAuthConfig).mockResolvedValue(config);
  const user = { access_token: 'callback-access' } as User;
  const callback = vi
    .spyOn(UserManager.prototype, 'signinRedirectCallback')
    .mockRejectedValueOnce(new Error('state mismatch'))
    .mockResolvedValueOnce(user);
  history.replaceState(null, '', '/auth/callback?code=bad&state=wrong');
  const first = completeCognitoLogin();
  expect(completeCognitoLogin()).toBe(first);
  await expect(first).rejects.toThrow('state mismatch');
  expect(callback).toHaveBeenCalledTimes(1);
  expect(callback).toHaveBeenCalledWith(`${location.origin}/auth/callback?code=bad&state=wrong`);
  history.replaceState(null, '', '/auth/callback?code=valid&state=matching');
  await expect(completeCognitoLogin()).resolves.toBe(user);
  expect(callback).toHaveBeenCalledTimes(2);
  expect(callback).toHaveBeenLastCalledWith(
    `${location.origin}/auth/callback?code=valid&state=matching`,
  );
});

describe('Cognito token renewal', () => {
  it.each([null, { access_token: 'expired-token' }])(
    'skips silent renewal when the stored user has no refresh token: %j',
    async (user) => {
      vi.spyOn(UserManager.prototype, 'getUser').mockResolvedValue(user as User | null);
      const renew = vi.spyOn(UserManager.prototype, 'signinSilent').mockResolvedValue(null);
      await expect(refreshCognitoToken(config)).rejects.toThrow('Phiên Cognito đã hết hạn');
      expect(renew).not.toHaveBeenCalled();
    },
  );

  it.each([null, { access_token: '' }])(
    'rejects silent renewal with no usable access token: %j',
    async (user) => {
      vi.spyOn(UserManager.prototype, 'getUser').mockResolvedValue({
        refresh_token: 'stored-refresh',
      } as User);
      vi.spyOn(UserManager.prototype, 'signinSilent').mockResolvedValue(user as User | null);
      await expect(refreshCognitoToken(config)).rejects.toThrow('Không làm mới được phiên Cognito');
    },
  );

  it('returns the renewed token and propagates an OIDC rejection', async () => {
    vi.spyOn(UserManager.prototype, 'getUser').mockResolvedValue({
      refresh_token: 'stored-refresh',
    } as User);
    vi.spyOn(UserManager.prototype, 'signinSilent')
      .mockResolvedValueOnce({ access_token: 'new-access' } as User)
      .mockRejectedValueOnce(new Error('refresh revoked'));
    await expect(refreshCognitoToken(config)).resolves.toBe('new-access');
    await expect(refreshCognitoToken(config)).rejects.toThrow('refresh revoked');
  });
});
