// @vitest-environment jsdom
import { act } from 'react';
import { expect, it } from 'vitest';
import {
  button,
  click,
  deferred,
  expectReadRetry,
  host,
  household,
  mount,
  request,
  setField,
  setupAdminViewTest,
} from './__tests__/admin-test-fixtures';
import { AdminAccountsView } from './index';

setupAdminViewTest();

it('ẩn dữ liệu hộ gia đình khi gặp lỗi 403 và tải lại khi thử lại', async () => {
  await expectReadRetry({
    endpoint: '/admin/households',
    view: <AdminAccountsView currentUserId="admin-1" />,
    data: [household],
    loading: 'Đang tải danh sách hộ',
    content: 'owner@example.test',
  });
});

it('chỉ chỉnh sửa hạn mức được chọn và giữ lại chỉnh sửa bị từ chối để thử lại', async () => {
  request.mockResolvedValueOnce([household]);
  await mount(<AdminAccountsView currentUserId="admin-1" />);
  await click('Sửa hạn mức');
  await click('Hủy');
  expect(request).toHaveBeenCalledTimes(1);
  await click('Sửa hạn mức');
  await act(async () => {
    const [cameras, storage, retention] = host.querySelectorAll(
      'input[type="number"]',
    ) as NodeListOf<HTMLInputElement>;
    setField(cameras, '12');
    setField(storage, '250');
    setField(retention, '60');
    setField(host.querySelector('select')!, 'PREMIUM');
  });
  const write = deferred();
  request.mockReturnValueOnce(write.promise);
  await click('Lưu');
  expect(button('Lưu').disabled).toBe(true);
  expect(request).toHaveBeenLastCalledWith('/admin/households/owner-1/quota', {
    method: 'PATCH',
    body: '{"maxCameras":12,"storageQuotaGb":250,"retentionDays":60,"servicePlan":"PREMIUM"}',
  });
  await act(async () => write.reject(new Error('Quota rejected')));
  expect(host.textContent).toContain('Quota rejected');
  expect(host.textContent).not.toContain('Đã cập nhật hạn mức');
  expect(host.querySelector('select')?.value).toBe('PREMIUM');
  expect(button('Lưu').disabled).toBe(false);
  request.mockResolvedValueOnce({}).mockResolvedValueOnce([
    {
      ...household,
      maxCameras: 12,
      storageQuotaGb: 250,
      retentionDays: 60,
      servicePlan: 'PREMIUM',
    },
  ]);
  await click('Lưu');
  expect(request).toHaveBeenLastCalledWith('/admin/households');
  expect(host.querySelector('select')).toBeNull();
  expect(host.textContent).toContain('3/12 cam');
  expect(host.textContent).toContain('TTL 60d');
  expect(host.textContent).toContain('Đã cập nhật hạn mức');
});

it('bảo vệ admin đang đăng nhập và tải lại hộ gia đình đã chọn sau khi khóa và mở khóa', async () => {
  const self = {
    ...household,
    ownerId: 'ADMIN-1',
    ownerRole: 'ADMIN',
    ownerEmail: 'admin@example.test',
  };
  const inactive = { ...household, ownerActive: false };
  request
    .mockResolvedValueOnce([self, household])
    .mockRejectedValueOnce(new Error('Status denied'))
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce([self, inactive])
    .mockResolvedValueOnce({})
    .mockResolvedValueOnce([self, household]);
  await mount(<AdminAccountsView currentUserId="admin-1" />);
  expect(host.querySelector('tbody tr')?.querySelector('button')).toBeNull();
  await click('Khóa');
  expect(request).toHaveBeenLastCalledWith('/admin/users/owner-1/status', {
    method: 'PATCH',
    body: '{"isActive":false}',
  });
  expect(host.textContent).toContain('Status denied');
  expect(host.textContent).not.toContain('Đã tạm khóa tài khoản');
  await click('Khóa');
  expect(host.textContent).toContain('Đã tạm khóa tài khoản owner@example.test');
  await click('Mở khóa');
  expect(request).toHaveBeenNthCalledWith(5, '/admin/users/owner-1/status', {
    method: 'PATCH',
    body: '{"isActive":true}',
  });
  expect(host.textContent).toContain('Đã kích hoạt lại tài khoản owner@example.test');
});

it('không cho phép tự quản lý vai trò của chính mình khi chuyển sang tab tài khoản', async () => {
  request.mockResolvedValueOnce([household]).mockResolvedValueOnce({
    data: [
      {
        id: 'admin-1',
        role: 'ADMIN',
        email: 'admin@example.test',
        fullName: 'Admin',
        isActive: true,
      },
    ],
    meta: { page: 1, pageSize: 20, total: 1 },
  });
  await mount(<AdminAccountsView currentUserId="admin-1" />);
  await click('Danh sách tài khoản & Vai trò');
  expect(button('Danh sách tài khoản & Vai trò').getAttribute('aria-selected')).toBe('true');
  expect(request).toHaveBeenLastCalledWith('/users?page=1', { signal: expect.any(AbortSignal) });
  expect(host.querySelector('tbody tr')?.textContent).toContain('Tài khoản của bạn');
  expect(host.querySelector('tbody tr button')).toBeNull();
  await click('Hộ gia đình & Hạn mức');
  expect(host.textContent).toContain('owner@example.test');
});
