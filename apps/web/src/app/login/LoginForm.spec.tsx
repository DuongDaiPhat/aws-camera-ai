// @vitest-environment jsdom
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { LoginForm } from './LoginForm';
import { getAuthConfig } from '@/lib/auth-config';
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

describe('login form', () => {
  it('prevents submitting credentials through a native GET while JavaScript is loading', () => {
    const host = document.createElement('div');
    host.innerHTML = renderToStaticMarkup(<LoginForm />);
    expect(host.querySelector('form')).toBeNull();
    expect(host.textContent).toContain('Đang tải');
  });

  it('submits the actual autofilled field values and preserves spaces in the password', async () => {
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
      // Browser autofill can update native values without firing a React change event.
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

it('does not schedule an entrance after failed authentication', async () => {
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

it('renders inline email/password form for Cognito and signs in without Hosted UI redirect', async () => {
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
] as const)('displays localized error message for CognitoLoginError %s', async (code, expected) => {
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
});
