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

  it('stores access token, session cookie, and a valid oidc-client-ts User via storeUser', async () => {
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

  it('throws when auth provider is not cognito', async () => {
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

  it('maps 401, 423, and 500 responses to CognitoLoginError codes', async () => {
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

  it('falls back to sessionStorage when manager.storeUser is unavailable', async () => {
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

  it('posts exact credentials to the Cognito proxy and avoids an OIDC refresh session when the response omits refresh_token', async () => {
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
    'preserves the Cognito login error for a non-JSON HTTP %s response without storing a session',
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
