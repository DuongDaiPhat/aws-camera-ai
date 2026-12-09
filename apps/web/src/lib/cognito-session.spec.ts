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

it('sử dụng PKCE authorization code và giới hạn phạm vi OIDC manager theo issuer và app client', async () => {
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

it('gửi nonce mới cho mỗi lần chuyển hướng managed-login', async () => {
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

it('dùng chung một lần trao đổi callback cho mỗi URL và cho phép callback mới tiếp tục sau khi bị từ chối', async () => {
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

describe('Gia hạn token Cognito', () => {
  it.each([null, { access_token: 'expired-token' }])(
    'bỏ qua làm mới ngầm khi người dùng đã lưu không có refresh token: %j',
    async (user) => {
      vi.spyOn(UserManager.prototype, 'getUser').mockResolvedValue(user as User | null);
      const renew = vi.spyOn(UserManager.prototype, 'signinSilent').mockResolvedValue(null);
      await expect(refreshCognitoToken(config)).rejects.toThrow('Phiên Cognito đã hết hạn');
      expect(renew).not.toHaveBeenCalled();
    },
  );

  it.each([null, { access_token: '' }])(
    'từ chối làm mới ngầm khi không có access token hợp lệ: %j',
    async (user) => {
      vi.spyOn(UserManager.prototype, 'getUser').mockResolvedValue({
        refresh_token: 'stored-refresh',
      } as User);
      vi.spyOn(UserManager.prototype, 'signinSilent').mockResolvedValue(user as User | null);
      await expect(refreshCognitoToken(config)).rejects.toThrow('Không làm mới được phiên Cognito');
    },
  );

  it('trả về token mới và lan truyền lỗi từ chối OIDC', async () => {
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
