// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Sidebar } from '@/components/layout/Sidebar';
import { ApiError, apiFetch } from '@/lib/api-client';
import type { CurrentUser } from '@/lib/auth-client';
import { CreateUserView } from './CreateUserView';

vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  apiFetch: vi.fn(),
}));

describe('account creation', () => {
  it.each([
    ['ADMIN', true],
    ['CAREGIVER', false],
    ['VIEWER', false],
  ] as const)('shows account management for %s only when authorized', async (role, visible) => {
    const user: CurrentUser = {
      id: 'user',
      email: 'user@example.test',
      fullName: 'Người dùng',
      role,
      isActive: true,
      createdAt: '2026-11-06T00:00:00.000Z',
    };
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    );
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: Promise.resolve() },
    });
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () =>
        root.render(
          <Sidebar
            expanded
            onToggle={() => {}}
            user={user}
            activeNav="dashboard"
            onSelectNav={() => {}}
            onLogout={() => {}}
          />,
        ),
      );
      expect(host.querySelector('nav')?.textContent?.includes('Tài khoản & Hộ gia đình')).toBe(
        visible,
      );
    } finally {
      await act(async () => root.unmount());
      Reflect.deleteProperty(document, 'fonts');
      vi.unstubAllGlobals();
    }
  });

  it('defaults to VIEWER and offers the other two roles explicitly', () => {
    const html = renderToStaticMarkup(<CreateUserView />);
    expect(html).toContain('<option value="VIEWER" selected=""');
    expect(html).toContain('<option value="CAREGIVER"');
    expect(html).toContain('<option value="ADMIN"');
    expect(html).toContain('name="cognitoSub"');
    expect(html).not.toContain('type="password"');
  });
});

it('posts a normalized Cognito identity as VIEWER, disables duplicate submit, and clears after success', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onCreated = vi.fn();
  let resolve!: (value: unknown) => void;
  vi.mocked(apiFetch)
    .mockReset()
    .mockReturnValueOnce(
      new Promise((res) => {
        resolve = res;
      }),
    );
  try {
    await act(async () => root.render(<CreateUserView onCreated={onCreated} />));
    const [name, email, sub] = host.querySelectorAll('input');
    name.value = '  Người xem A  ';
    email.value = 'viewer-a@example.test';
    sub.value = '  oidc-subject-1  ';
    const submit = host.querySelector('button')!;
    await act(async () => submit.click());
    expect(host.querySelector('fieldset')?.disabled).toBe(true);
    await act(async () => submit.click());
    expect(apiFetch).toHaveBeenCalledOnce();
    expect(apiFetch).toHaveBeenCalledWith('/users', {
      method: 'POST',
      body: '{"email":"viewer-a@example.test","fullName":"Người xem A","cognitoSub":"oidc-subject-1","role":"VIEWER"}',
    });
    expect(onCreated).not.toHaveBeenCalled();
    await act(async () => resolve({ email: 'viewer-a@example.test', role: 'VIEWER' }));
    expect(host.querySelector('fieldset')?.disabled).toBe(false);
    expect(host.querySelector('[role="status"]')?.textContent).toContain(
      'viewer-a@example.test với vai trò VIEWER',
    );
    expect(onCreated).toHaveBeenCalledOnce();
    expect(email.value).toBe('');
    expect(sub.value).toBe('');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([
  [
    new ApiError(409, 'CONFLICT', 'Cognito subject already linked'),
    'Cognito subject already linked',
  ],
  [new Error('Network lost'), 'Không thể tạo tài khoản'],
])('keeps the draft and reports account creation failure: %s', async (error, expected) => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const onCreated = vi.fn();
  vi.mocked(apiFetch).mockReset().mockRejectedValueOnce(error);
  try {
    await act(async () => root.render(<CreateUserView onCreated={onCreated} />));
    const [name, email, sub] = host.querySelectorAll('input');
    name.value = 'Người giám sát A';
    email.value = 'caregiver@example.test';
    sub.value = 'already-linked';
    host.querySelector('select')!.value = 'CAREGIVER';
    await act(async () => host.querySelector('button')!.click());
    expect(apiFetch).toHaveBeenCalledWith('/users', {
      method: 'POST',
      body: '{"email":"caregiver@example.test","fullName":"Người giám sát A","cognitoSub":"already-linked","role":"CAREGIVER"}',
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(expected);
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.querySelector('fieldset')?.disabled).toBe(false);
    expect(email.value).toBe('caregiver@example.test');
    expect(onCreated).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
