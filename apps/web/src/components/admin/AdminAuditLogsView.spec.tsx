// @vitest-environment jsdom
import { act } from 'react';
import { expect, it } from 'vitest';
import {
  auditPage,
  click,
  expectReadRetry,
  host,
  mount,
  request,
  setField,
  setupAdminViewTest,
} from './__tests__/admin-test-fixtures';
import { AdminAuditLogsView } from './index';

setupAdminViewTest();

it('ẩn dữ liệu nhật ký kiểm toán khi gặp lỗi 403 và tải lại khi thử lại', async () => {
  await expectReadRetry({
    endpoint: '/admin/audit-logs?page=1&pageSize=5',
    view: <AdminAuditLogsView />,
    data: auditPage,
    loading: 'Đang tải nhật ký',
    content: 'USER_ROLE_CHANGED',
  });
});

it('kết hợp bộ lọc nhật ký với phân trang và đặt lại trang khi tìm kiếm, lọc hành động hoặc đổi kích thước trang', async () => {
  request
    .mockResolvedValueOnce(auditPage)
    .mockResolvedValueOnce({ ...auditPage, page: 2 })
    .mockResolvedValueOnce(auditPage)
    .mockResolvedValueOnce(auditPage)
    .mockResolvedValueOnce({ ...auditPage, pageSize: 10 })
    .mockResolvedValueOnce({ ...auditPage, items: [], total: 0, pageSize: 10 });
  await mount(<AdminAuditLogsView />);
  expect(host.querySelector('tbody')?.textContent).toContain('admin@example.test (ADMIN)');
  expect(host.querySelector('tbody')?.textContent).toContain('USER:12345678');
  expect(host.querySelector('tbody')?.textContent).toContain('{"role":"VIEWER"}');
  expect(host.querySelector('tbody')?.textContent).toContain('Hệ thống');
  expect(host.querySelector('tbody')?.textContent).toContain('Thành công');
  await click('Trang sau');
  expect(request).toHaveBeenLastCalledWith('/admin/audit-logs?page=2&pageSize=5');
  await act(async () => setField(host.querySelector('input')!, '  admin+qa@example.test  '));
  await click('Lọc nhật ký');
  expect(request).toHaveBeenLastCalledWith(
    '/admin/audit-logs?page=1&pageSize=5&search=admin%2Bqa%40example.test',
  );
  await act(async () => setField(host.querySelector('select')!, 'USER_ROLE_CHANGED'));
  expect(request).toHaveBeenLastCalledWith(
    '/admin/audit-logs?page=1&pageSize=5&action=USER_ROLE_CHANGED&search=admin%2Bqa%40example.test',
  );
  await click('Hiển thị 10 sự kiện mỗi trang');
  expect(request).toHaveBeenLastCalledWith(
    '/admin/audit-logs?page=1&pageSize=10&action=USER_ROLE_CHANGED&search=admin%2Bqa%40example.test',
  );
  await click('Làm mới');
  expect(host.textContent).toContain('Không tìm thấy bản ghi nhật ký phù hợp');
  expect(host.querySelector('table')).toBeNull();
});
