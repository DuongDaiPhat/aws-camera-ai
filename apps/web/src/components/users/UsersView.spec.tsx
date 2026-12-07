// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, apiFetch } from '@/lib/api-client';
import { UsersView } from './UsersView';

vi.mock('@/lib/api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api-client')>()),
  apiFetch: vi.fn(),
}));

describe('account management', () => {
  it('shows the list first and saves only the selected account', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const host = document.createElement('div');
    document.body.append(host);
    const root = createRoot(host);
    const admin = {
      id: 'admin',
      email: 'admin@example.org',
      cognitoEmail: 'admin@example.org',
      isCognitoLinked: true,
      fullName: 'Admin',
      role: 'ADMIN',
      isActive: true,
    };
    const viewer = {
      id: 'viewer',
      email: 'viewer@example.org',
      cognitoEmail: 'viewer-login@example.org',
      isCognitoLinked: true,
      fullName: 'Người dùng',
      role: 'VIEWER',
      isActive: true,
    };
    const updated = { ...viewer, role: 'CAREGIVER' };
    vi.mocked(apiFetch)
      .mockResolvedValueOnce({ data: [admin, viewer], meta: { page: 1, pageSize: 20, total: 2 } })
      .mockResolvedValueOnce(updated)
      .mockResolvedValueOnce({ data: [admin, updated], meta: { page: 1, pageSize: 20, total: 2 } });

    try {
      await act(async () => root.render(<UsersView currentUserId={admin.id} />));
      expect(host.querySelector('form')).toBeNull();
      const [adminRow, viewerRow] = host.querySelectorAll('tbody tr');
      expect(adminRow.textContent).toContain('Tài khoản của bạn');
      expect(adminRow.querySelector('button')).toBeNull();
      expect(adminRow.textContent?.match(/admin@example\.org/g)).toHaveLength(1);
      expect(viewerRow.textContent).toContain('Cognito viewer-login@example.org');
      expect(viewerRow.textContent).toContain('Argus AI viewer@example.org');

      act(() => viewerRow.querySelector('button')!.click());
      const role = viewerRow.querySelector('select')!;
      act(() => {
        role.value = 'CAREGIVER';
        role.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await act(async () => viewerRow.querySelector('button')!.click());

      expect(apiFetch).toHaveBeenCalledWith('/users/viewer/role', {
        method: 'PATCH',
        body: JSON.stringify({ role: 'CAREGIVER' }),
      });
      expect(viewerRow.textContent).toContain('Người giám sát');
      expect(adminRow.textContent).toContain('Quản trị viên');
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});

const viewer = {
  id: 'viewer-1',
  email: 'viewer@example.test',
  fullName: 'Viewer A',
  role: 'VIEWER',
  isActive: false,
  isCognitoLinked: false,
};
const firstPage = { data: [viewer], meta: { page: 1, pageSize: 1, total: 2 } };

it('retains the role draft on forbidden save and discards it on cancellation', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const request = vi.mocked(apiFetch).mockReset().mockResolvedValueOnce(firstPage);
  let fail!: (reason: unknown) => void;
  request.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      fail = reject;
    }),
  );
  try {
    await act(async () => root.render(<UsersView currentUserId="admin-1" />));
    const row = host.querySelector('tbody tr')!;
    expect(row.textContent).toContain('Chưa liên kết Cognito');
    expect(row.textContent).toContain('Đã vô hiệu hóa');
    await act(async () => row.querySelector('button')!.click());
    const role = row.querySelector('select')!;
    const [save, cancel] = row.querySelectorAll('button');
    expect(save.disabled).toBe(true);
    await act(async () => save.click());
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => {
      role.value = 'ADMIN';
      role.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await act(async () => save.click());
    expect(role.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
    expect(save.disabled).toBe(true);
    expect(request).toHaveBeenLastCalledWith('/users/viewer-1/role', {
      method: 'PATCH',
      body: '{"role":"ADMIN"}',
    });
    await act(async () => fail(new ApiError(403, 'FORBIDDEN', 'Không được đổi quyền')));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Không được đổi quyền');
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(role.value).toBe('ADMIN');
    expect(save.disabled).toBe(false);
    await act(async () => cancel.click());
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(row.querySelector('select')).toBeNull();
    expect(row.querySelector('[data-role]')?.getAttribute('data-role')).toBe('VIEWER');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it('loads, recovers from an API error, paginates, and reloads the list after creating an account', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let fail!: (reason: unknown) => void;
  const nextUser = { ...viewer, id: 'viewer-2', email: 'second@example.test' };
  const secondPage = { data: [nextUser], meta: { page: 2, pageSize: 1, total: 2 } };
  const request = vi
    .mocked(apiFetch)
    .mockReset()
    .mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    )
    .mockResolvedValueOnce(firstPage)
    .mockResolvedValueOnce(secondPage)
    .mockResolvedValueOnce(nextUser)
    .mockResolvedValueOnce(secondPage)
    .mockResolvedValueOnce({ data: [], meta: { page: 1, pageSize: 1, total: 0 } });
  const click = async (label: string) =>
    act(async () => {
      [...host.querySelectorAll('button')].find((btn) => btn.textContent === label)!.click();
    });
  try {
    await act(async () => root.render(<UsersView currentUserId="admin-1" />));
    expect(host.querySelector('[role="status"]')?.textContent).toContain('Đang tải tài khoản');
    await act(async () => fail(new ApiError(503, 'SERVICE_UNAVAILABLE', 'Read unavailable')));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('Read unavailable');
    await click('Tải lại');
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.textContent).toContain('viewer@example.test');
    const [, next] = host.querySelectorAll<HTMLButtonElement>('nav button');
    const firstSignal = request.mock.calls[1][1]?.signal;
    await act(async () => next.click());
    expect(firstSignal?.aborted).toBe(true);
    expect(request).toHaveBeenLastCalledWith('/users?page=2', {
      signal: expect.any(AbortSignal),
    });
    expect(host.textContent).toContain('second@example.test');
    expect(host.textContent).not.toContain('viewer@example.test');
    await click('+ Tạo tài khoản');
    const [name, email, sub] = host.querySelectorAll<HTMLInputElement>('form input');
    name.value = 'New Viewer';
    email.value = 'third@example.test';
    sub.value = 'new-subject';
    await click('Tạo tài khoản');
    expect(request).toHaveBeenLastCalledWith('/users?page=2', {
      signal: expect.any(AbortSignal),
    });
    await click('Đóng biểu mẫu');
    expect(host.querySelector('form')).toBeNull();
    await click('Trước');
    expect(request).toHaveBeenLastCalledWith('/users?page=1', {
      signal: expect.any(AbortSignal),
    });
    expect(host.textContent).toContain('Chưa có tài khoản');
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});
