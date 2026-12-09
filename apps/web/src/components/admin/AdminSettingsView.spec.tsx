// @vitest-environment jsdom
import { act } from 'react';
import { expect, it } from 'vitest';
import {
  button,
  click,
  deferred,
  expectReadRetry,
  host,
  mount,
  request,
  setField,
  settings,
  setupAdminViewTest,
} from './__tests__/admin-test-fixtures';
import { AdminSettingsView } from './index';

setupAdminViewTest();

it('ẩn dữ liệu cài đặt khi gặp lỗi 403 và tải lại khi thử lại', async () => {
  await expectReadRetry({
    endpoint: '/admin/settings',
    view: <AdminSettingsView />,
    data: settings,
    loading: 'Đang tải cài đặt',
    content: 'locked@example.test',
  });
});

it('chỉ lưu giới hạn số và các công tắc chính sách đã thay đổi sau khi yêu cầu cài đặt thành công', async () => {
  request.mockResolvedValueOnce(settings);
  await mount(<AdminSettingsView />);
  expect(host.textContent).toContain('Đã cấu hình token');
  expect(host.querySelector('tbody')?.textContent).toContain('Đang hoạt động');
  expect(host.querySelector('tbody')?.textContent).toContain('Đã khóa');
  const [timeout, attempts, confidence, upload, mfa, signup] = host.querySelectorAll('input');
  await act(async () => {
    setField(timeout, '120');
    setField(attempts, '8');
    setField(confidence, '0.75');
    setField(upload, '42');
    mfa.click();
    signup.click();
  });
  const write = deferred();
  request.mockReturnValueOnce(write.promise);
  await click('Lưu cài đặt hệ thống');
  expect(button('Đang lưu…').disabled).toBe(true);
  expect(request).toHaveBeenLastCalledWith('/admin/settings', {
    method: 'PATCH',
    body: '{"sessionTimeoutMinutes":120,"requireMfaForAdmin":true,"allowSelfSignup":false,"maxLoginAttempts":8,"aiConfidenceFloor":0.75,"maxUploadMb":42}',
  });
  await act(async () => write.reject(new Error('Policy forbidden')));
  expect(host.textContent).toContain('Policy forbidden');
  expect(host.textContent).not.toContain('Đã lưu cấu hình');
  expect(mfa.checked).toBe(true);
  request.mockResolvedValueOnce({}).mockResolvedValueOnce({
    ...settings,
    integrations: { ...settings.integrations, telegramEnabled: false },
    loginPolicy: {
      sessionTimeoutMinutes: 120,
      requireMfaForAdmin: true,
      allowSelfSignup: false,
      maxLoginAttempts: 8,
    },
    technicalLimits: { aiConfidenceFloor: 0.75, maxUploadMb: 42 },
  });
  await click('Lưu cài đặt hệ thống');
  expect(request).toHaveBeenLastCalledWith('/admin/settings');
  expect(host.textContent).toContain('Đã lưu cấu hình');
  expect(host.textContent).toContain('Chưa bật token');
  expect(host.querySelector('input')?.value).toBe('120');
});
