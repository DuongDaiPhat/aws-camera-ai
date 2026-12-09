import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiFetch } from './api-client';
import { getAuthConfig } from './auth-config';
import { markBrowserSession } from './auth-session';
import { getCurrentUser, login, logout } from './auth-client';

const mocks = vi.hoisted(() => ({
  revokeTokens: vi.fn(),
  removeUser: vi.fn(),
  assign: vi.fn(),
  setAccessToken: vi.fn(),
  clearBrowserSession: vi.fn(),
}));

vi.mock('./api-client', () => ({ apiFetch: vi.fn(), setAccessToken: mocks.setAccessToken }));
vi.mock('./auth-session', () => ({
  clearBrowserSession: mocks.clearBrowserSession,
  markBrowserSession: vi.fn(),
}));
vi.mock('./auth-config', () => ({
  getAuthConfig: vi.fn(),
}));
vi.mock('./cognito-session', () => ({ getCognitoManager: async () => mocks }));

afterEach(() => vi.unstubAllGlobals());

describe('Đăng xuất Cognito', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getAuthConfig).mockResolvedValue({
      provider: 'cognito',
      cognito: {
        authority: 'https://issuer.invalid/pool',
        domain: 'https://auth.example.test',
        clientId: 'test-client',
        scope: 'openid email profile',
      },
    });
    vi.stubGlobal('window', {
      location: { origin: 'http://localhost:3000', assign: mocks.assign },
    });
  });

  it.each([false, true])(
    'xóa cả hai phiên khi thu hồi token thất bại: %s',
    async (revocationFails) => {
      if (revocationFails)
        mocks.revokeTokens.mockRejectedValue(new Error('revocation unavailable'));

      await expect(logout()).resolves.toBe('redirect');

      expect(mocks.removeUser).toHaveBeenCalledOnce();
      expect(mocks.setAccessToken).toHaveBeenCalledWith(null);
      expect(mocks.clearBrowserSession).toHaveBeenCalledOnce();
      const url = new URL(mocks.assign.mock.calls[0][0]);
      expect(url.origin).toBe('https://auth.example.test');
      expect(url.pathname).toBe('/logout');
      expect(url.searchParams.get('client_id')).toBe('test-client');
      expect(url.searchParams.get('logout_uri')).toBe('http://localhost:3000');
    },
  );
});

describe('xác thực cục bộ', () => {
  const credentials = { email: 'new-user@example.test', password: 'test password only' };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(getAuthConfig).mockResolvedValue({ provider: 'jwt' });
  });

  it('chỉ thiết lập phiên sau khi POST đăng nhập thành công', async () => {
    const tokens = { accessToken: 'local-access', refreshToken: '', expiresIn: 900 };
    vi.mocked(apiFetch).mockResolvedValueOnce(tokens);
    await expect(login(credentials)).resolves.toEqual(tokens);
    expect(apiFetch).toHaveBeenCalledWith('/auth/login', {
      method: 'POST',
      body: JSON.stringify(credentials),
    });
    expect(mocks.setAccessToken).toHaveBeenCalledWith('local-access');
    expect(markBrowserSession).toHaveBeenCalledOnce();
  });

  it('lan truyền lỗi từ chối đăng nhập cục bộ mà không tạo phiên trình duyệt', async () => {
    vi.mocked(apiFetch).mockRejectedValueOnce(new Error('login denied'));
    await expect(login(credentials)).rejects.toThrow('login denied');
    expect(mocks.setAccessToken).not.toHaveBeenCalled();
    expect(markBrowserSession).not.toHaveBeenCalled();
  });

  it('lấy danh tính từ server và xóa token cục bộ sau khi đăng xuất', async () => {
    const user = { id: 'account-1', role: 'VIEWER' };
    vi.mocked(apiFetch).mockResolvedValueOnce(user).mockResolvedValueOnce(undefined);
    await expect(getCurrentUser()).resolves.toEqual(user);
    expect(apiFetch).toHaveBeenNthCalledWith(1, '/auth/me');
    await expect(logout()).resolves.toBeUndefined();
    expect(apiFetch).toHaveBeenNthCalledWith(2, '/auth/logout', { method: 'POST' });
    expect(mocks.setAccessToken).toHaveBeenCalledWith(null);
    expect(mocks.clearBrowserSession).toHaveBeenCalledOnce();
    expect(mocks.revokeTokens).not.toHaveBeenCalled();
  });
});
