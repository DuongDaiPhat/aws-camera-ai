// @vitest-environment jsdom
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { LoginForm } from './LoginForm';
import { ApiError, getAccessToken, setAccessToken } from '@/lib/api-client';
import { getAuthConfig } from '@/lib/auth-config';
import { markBrowserSession, SESSION_COOKIE } from '@/lib/auth-session';
import { CognitoLoginError, loginWithCognitoPassword } from '@/lib/cognito-password-login';
import { consumeLoginEntrance } from '@/lib/login-entrance';

const { loginMock, cognitoLoginMock, replace } = vi.hoisted(() => ({
  loginMock: vi.fn(),
  cognitoLoginMock: vi.fn(),
  replace: vi.fn(),
}));
vi.mock('@/lib/auth-config', () => ({ getAuthConfig: vi.fn(async () => ({ provider: 'jwt' })) }));
vi.mock('@/lib/cognito-password-login', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/cognito-password-login')>();
  return { ...actual, loginWithCognitoPassword: cognitoLoginMock };
});
vi.mock('@/lib/auth-client', () => ({ login: loginMock }));

Object.defineProperty(window, 'location', {
  value: { ...window.location, replace },
  configurable: true,
});

describe('LoginForm', () => {
  it('ngăn gửi thông tin đăng nhập qua GET gốc khi JavaScript đang tải', () => {
    const host = document.createElement('div');
    host.innerHTML = renderToStaticMarkup(<LoginForm />);
    expect(host.querySelector('form')).toBeNull();
    expect(host.textContent).toContain('Đang tải');
  });

  it('gửi đúng giá trị được trình duyệt tự điền và giữ nguyên khoảng trắng trong mật khẩu', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    loginMock.mockReset().mockResolvedValue(undefined);
    replace.mockClear();
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<LoginForm />));
      const form = host.querySelector('form')!;
      // Trình duyệt tự điền có thể cập nhật giá trị DOM gốc mà không kích hoạt sự kiện change của React.
      form.querySelector<HTMLInputElement>('[name="email"]')!.value = '  saved@example.test  ';
      form.querySelector<HTMLInputElement>('[name="password"]')!.value = ' password with spaces ';
      await act(async () =>
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
      );
      expect(loginMock).toHaveBeenCalledWith({
        email: 'saved@example.test',
        password: ' password with spaces ',
      });
      expect(replace).toHaveBeenCalledWith('/');
      expect(consumeLoginEntrance()).not.toBeNull();
      expect(consumeLoginEntrance()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});

it('không lên lịch hiệu ứng vào trang sau khi xác thực thất bại', async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  consumeLoginEntrance();
  loginMock.mockReset().mockRejectedValue(new Error('Invalid login'));
  replace.mockClear();
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LoginForm />));
    await act(async () =>
      host
        .querySelector('form')!
        .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(replace).not.toHaveBeenCalled();
    expect(consumeLoginEntrance()).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it('hiển thị form email/mật khẩu trực tiếp cho Cognito và đăng nhập không cần chuyển hướng Hosted UI', async () => {
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    value: true,
    configurable: true,
  });
  consumeLoginEntrance();
  cognitoLoginMock.mockReset().mockResolvedValue(undefined);
  replace.mockClear();
  vi.mocked(getAuthConfig).mockResolvedValueOnce({
    provider: 'cognito',
    cognito: {
      authority: 'https://issuer.invalid/pool',
      clientId: 'client',
      domain: 'https://login.invalid',
      scope: 'openid email profile',
    },
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(<LoginForm />));
    const form = host.querySelector('form');
    expect(form).not.toBeNull();
    form!.querySelector<HTMLInputElement>('[name="email"]')!.value = 'admin@camerai.local';
    form!.querySelector<HTMLInputElement>('[name="password"]')!.value = 'ArgusAI@2026!';
    await act(async () =>
      form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
    );
    expect(loginWithCognitoPassword).toHaveBeenCalledWith({
      email: 'admin@camerai.local',
      password: 'ArgusAI@2026!',
    });
    expect(replace).toHaveBeenCalledWith('/');
    expect(consumeLoginEntrance()).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it.each([
  ['EMAIL_OR_PASSWORD_INCORRECT', 'Email hoặc mật khẩu không đúng'],
  ['ACCOUNT_LOCKED', 'Tài khoản tạm khóa trong 15 phút'],
  ['UNKNOWN', 'Không kết nối được hệ thống'],
] as const)(
  'hiển thị thông báo lỗi bản địa hóa cho CognitoLoginError %s',
  async (code, expected) => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    cognitoLoginMock.mockReset().mockRejectedValue(new CognitoLoginError(code));
    vi.mocked(getAuthConfig).mockResolvedValueOnce({
      provider: 'cognito',
      cognito: {
        authority: 'https://issuer.invalid/pool',
        clientId: 'client',
        domain: 'https://login.invalid',
        scope: 'openid email profile',
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<LoginForm />));
      const form = host.querySelector('form')!;
      form.querySelector<HTMLInputElement>('[name="email"]')!.value = 'admin@camerai.local';
      form.querySelector<HTMLInputElement>('[name="password"]')!.value = 'ArgusAI@2026!';
      await act(async () =>
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })),
      );
      expect(host.querySelector('#login-error')?.textContent).toContain(expected);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  },
);

describe('đăng nhập cục bộ và tải cấu hình provider', () => {
  it('xóa thông tin xác thực trình duyệt trước đó và chặn gửi form khi tải cấu hình provider thất bại', async () => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    setAccessToken('stale-access');
    markBrowserSession();
    loginMock.mockClear();
    cognitoLoginMock.mockClear();
    vi.mocked(getAuthConfig).mockRejectedValueOnce(new Error('Configuration unavailable'));
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => root.render(<LoginForm />));
      expect(getAccessToken()).toBeNull();
      expect(document.cookie).not.toContain(SESSION_COOKIE);
      expect(host.querySelector('form')).toBeNull();
      expect(host.querySelector('[role="alert"]')?.textContent).toContain('Hãy tải lại trang');
      expect(loginMock).not.toHaveBeenCalled();
      expect(cognitoLoginMock).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  });

  it.each([
    [400, 'Thông tin chưa hợp lệ'],
    [401, 'Email hoặc mật khẩu không đúng'],
    [423, 'Tài khoản tạm khóa trong 15 phút'],
  ])('hiển thị lỗi API cục bộ %s và bật lại nút gửi form', async (status, message) => {
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      value: true,
      configurable: true,
    });
    consumeLoginEntrance();
    let fail!: (reason: unknown) => void;
    loginMock.mockReset().mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    replace.mockClear();
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    try {
      await act(async () => root.render(<LoginForm />));
      const password = host.querySelector<HTMLInputElement>('#password')!;
      const form = host.querySelector('form')!;
      const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      const visibility = form.querySelector<HTMLButtonElement>('[aria-label="Hiện mật khẩu"]')!;
      await act(async () => visibility.click());
      expect(password.type).toBe('text');
      await act(async () => visibility.click());
      expect(password.type).toBe('password');
      expect(loginMock).not.toHaveBeenCalled();
      password.value = 'test password';
      form.querySelector<HTMLInputElement>('#email')!.value = 'viewer@example.test';
      await act(async () => submit.click());
      expect(submit.disabled).toBe(true);
      expect(submit.textContent).toBe('Đang đăng nhập…');
      await act(async () => fail(new ApiError(status, 'LOGIN_REJECTED', 'Rejected by server')));
      expect(host.querySelector('[role="alert"]')?.textContent).toContain(message);
      expect(password.getAttribute('aria-describedby')).toBe('login-error');
      expect(submit.disabled).toBe(false);
      expect(replace).not.toHaveBeenCalled();
      expect(consumeLoginEntrance()).toBeNull();
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });
});
