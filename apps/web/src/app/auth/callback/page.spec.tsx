// @vitest-environment jsdom
import { User } from 'oidc-client-ts';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import CallbackPage from './page';
import { completeCognitoLogin } from '@/lib/cognito-session';
import { consumeLoginEntrance } from '@/lib/login-entrance';
import { setAccessToken } from '@/lib/api-client';
import { clearBrowserSession, SESSION_COOKIE } from '@/lib/auth-session';
const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('@/lib/cognito-session', () => ({ completeCognitoLogin: vi.fn() }));
vi.mock('@/lib/api-client', () => ({ setAccessToken: vi.fn() }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
describe('Hiệu ứng vào trang sau đăng nhập Cognito', () => {
  beforeEach(() => {
    consumeLoginEntrance();
    clearBrowserSession();
    vi.clearAllMocks();
    vi.mocked(completeCognitoLogin).mockReset();
  });
  it('chỉ xếp hàng một lượt hiệu ứng dùng một lần sau khi callback thành công', async () => {
    let resolve: (value: User) => void = () => {};
    vi.mocked(completeCognitoLogin).mockReturnValue(
      new Promise<User>((r) => {
        resolve = r;
      }) as ReturnType<typeof completeCognitoLogin>,
    );
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<CallbackPage />));
      expect(consumeLoginEntrance()).toBeNull();
      await act(async () =>
        resolve(
          new User({
            access_token: 'test-access-token',
            token_type: 'Bearer',
            profile: {
              sub: 'subject',
              iss: 'https://issuer.invalid',
              aud: 'client',
              iat: 1,
              exp: 9999999999,
            },
          }),
        ),
      );
      expect(setAccessToken).toHaveBeenCalledWith('test-access-token');
      expect(document.cookie).toContain(`${SESSION_COOKIE}=active`);
      expect(router.replace).toHaveBeenCalledWith('/');
      expect(router.refresh).toHaveBeenCalledOnce();
      expect(consumeLoginEntrance()).not.toBeNull();
      expect(consumeLoginEntrance()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
  it('không xếp hàng hiệu ứng khi callback thất bại', async () => {
    vi.mocked(completeCognitoLogin).mockRejectedValue(new Error('Invalid callback'));
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => root.render(<CallbackPage />));
      expect(consumeLoginEntrance()).toBeNull();
      expect(router.replace).not.toHaveBeenCalled();
      expect(router.refresh).not.toHaveBeenCalled();
      expect(setAccessToken).not.toHaveBeenCalled();
      expect(document.cookie).not.toContain(SESSION_COOKIE);
      expect(host.textContent).toContain('Không hoàn tất');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('bỏ qua callback thành công nếu hoàn tất sau khi trang đã unmount', async () => {
    let resolve!: (value: User) => void;
    vi.mocked(completeCognitoLogin).mockReturnValueOnce(
      new Promise((res) => {
        resolve = res;
      }),
    );
    const root = createRoot(document.createElement('div'));
    await act(async () => root.render(<CallbackPage />));
    await act(async () => root.unmount());
    await act(async () => resolve({ access_token: 'late-access' } as User));
    expect(setAccessToken).not.toHaveBeenCalled();
    expect(document.cookie).not.toContain(SESSION_COOKIE);
    expect(consumeLoginEntrance()).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });
});
