// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loginWithCognitoPassword } from './cognito-password-login';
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
});
