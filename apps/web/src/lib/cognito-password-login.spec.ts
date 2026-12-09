// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CognitoLoginError, loginWithCognitoPassword } from './cognito-password-login';
import * as cognitoSession from './cognito-session';
import { getCognitoManager } from './cognito-session';
import { getAccessToken, setAccessToken } from './api-client';
import { clearBrowserSession, SESSION_COOKIE } from './auth-session';

describe('loginWithCognitoPassword', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    setAccessToken(null);
    clearBrowserSession();
  });

  it('lưu access token, cookie phiên và đối tượng User oidc-client-ts hợp lệ qua storeUser', async () => {
    const authConfig = {
      provider: 'cognito' as const,
      cognito: {
        authority: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_test',
        clientId: 'test-client-id',
        domain: 'https://auth.example.test',
        scope: 'openid email profile',
      },
    };

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/config')) {
        return new Response(JSON.stringify(authConfig), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/auth/cognito-token')) {
        return new Response(
          JSON.stringify({
            access_token: 'access-tok-123',
            id_token: 'id-tok-456',
            refresh_token: 'refresh-tok-789',
            expires_in: 3600,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    await loginWithCognitoPassword({ email: 'admin@camerai.local', password: 'Password@123' });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getAccessToken()).toBe('access-tok-123');
    expect(document.cookie).toContain(`${SESSION_COOKIE}=active`);

    const manager = await getCognitoManager(authConfig);
    const storedUser = await manager.getUser();
    expect(storedUser).not.toBeNull();
    expect(storedUser?.access_token).toBe('access-tok-123');
    expect(storedUser?.refresh_token).toBe('refresh-tok-789');
  });

  it('ném lỗi khi auth provider không phải cognito', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ provider: 'jwt' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    await expect(
      loginWithCognitoPassword({ email: 'admin@camerai.local', password: 'Password@123' }),
    ).rejects.toThrow('Ứng dụng không dùng Cognito.');
  });

  it('ánh xạ mã phản hồi 401, 423 và 500 sang mã lỗi CognitoLoginError', async () => {
    const authConfig = {
      provider: 'cognito' as const,
      cognito: {
        authority: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_test',
        clientId: 'test-client-id',
        domain: 'https://auth.example.test',
        scope: 'openid email profile',
      },
    };

    const mockTokenStatus = (status: number, body: Record<string, unknown> = {}) => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.endsWith('/auth/config')) {
          return new Response(JSON.stringify(authConfig), { status: 200 });
        }
        return new Response(JSON.stringify(body), { status });
      });
    };

    mockTokenStatus(401);
    await expect(
      loginWithCognitoPassword({ email: 'admin@camerai.local', password: 'wrong' }),
    ).rejects.toMatchObject({ name: 'CognitoLoginError', code: 'EMAIL_OR_PASSWORD_INCORRECT' });

    vi.restoreAllMocks();
    mockTokenStatus(423);
    await expect(
      loginWithCognitoPassword({ email: 'admin@camerai.local', password: 'wrong' }),
    ).rejects.toMatchObject({ name: 'CognitoLoginError', code: 'ACCOUNT_LOCKED' });

    vi.restoreAllMocks();
    mockTokenStatus(500, { message: 'Internal error' });
    await expect(
      loginWithCognitoPassword({ email: 'admin@camerai.local', password: 'wrong' }),
    ).rejects.toThrow(CognitoLoginError);
  });

  it('dự phòng lưu vào sessionStorage khi manager.storeUser không khả dụng', async () => {
    const authConfig = {
      provider: 'cognito' as const,
      cognito: {
        authority: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_test',
        clientId: 'test-client-id',
        domain: 'https://auth.example.test',
        scope: 'openid email profile',
      },
    };
    vi.spyOn(cognitoSession, 'getCognitoManager').mockResolvedValueOnce({} as never);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/auth/config')) {
        return new Response(JSON.stringify(authConfig), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          access_token: 'acc-fallback',
          refresh_token: 'ref-fallback',
        }),
        { status: 200 },
      );
    });

    await loginWithCognitoPassword({ email: 'admin@camerai.local', password: 'Password@123' });

    const raw = window.sessionStorage.getItem(
      `oidc.user:${authConfig.cognito.authority}:${authConfig.cognito.clientId}`,
    );
    expect(raw).toContain('acc-fallback');
  });

  it('gửi chính xác thông tin đăng nhập tới proxy Cognito và bỏ qua phiên làm mới OIDC khi phản hồi thiếu refresh_token', async () => {
    const config = {
      provider: 'cognito',
      cognito: {
        authority: 'https://issuer.invalid/no-refresh',
        clientId: 'test-client-no-refresh',
        domain: 'https://auth.example.test',
        scope: 'openid email profile',
      },
    } as const;
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(config))
      .mockResolvedValueOnce(Response.json({ access_token: 'access-only' }));
    const manager = vi.spyOn(cognitoSession, 'getCognitoManager');
    await loginWithCognitoPassword({
      email: 'viewer@example.test',
      password: ' password with spaces ',
    });
    expect(fetchMock).toHaveBeenNthCalledWith(2, expect.stringMatching(/\/auth\/cognito-token$/), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"username":"viewer@example.test","password":" password with spaces ","clientId":"test-client-no-refresh"}',
    });
    expect(manager).not.toHaveBeenCalled();
    expect(getAccessToken()).toBe('access-only');
    expect(document.cookie).toContain(`${SESSION_COOKIE}=active`);
  });

  it.each([
    [400, 'EMAIL_OR_PASSWORD_INCORRECT'],
    [502, 'UNKNOWN'],
  ])(
    'giữ nguyên lỗi đăng nhập Cognito cho phản hồi HTTP %s không phải JSON mà không lưu phiên',
    async (status, code) => {
      vi.spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          Response.json({
            provider: 'cognito',
            cognito: {
              authority: 'https://issuer.invalid/pool',
              clientId: 'test-client',
              domain: 'https://auth.example.test',
              scope: 'openid',
            },
          }),
        )
        .mockResolvedValueOnce(new Response('not JSON', { status }));
      await expect(
        loginWithCognitoPassword({ email: 'viewer@example.test', password: 'wrong fixture' }),
      ).rejects.toMatchObject({ code });
      expect(getAccessToken()).toBeNull();
      expect(document.cookie).not.toContain(SESSION_COOKIE);
    },
  );
});
