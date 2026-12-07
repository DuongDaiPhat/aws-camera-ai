// @vitest-environment jsdom
import { expect, it } from 'vitest';
import {
  click,
  expectReadRetry,
  host,
  incident,
  mount,
  request,
  services,
  setupAdminViewTest,
} from './__tests__/admin-test-fixtures';
import { AdminServicesView } from './index';

setupAdminViewTest();

it('keeps services data hidden on 403 and reloads it on retry', async () => {
  await expectReadRetry({
    endpoint: '/admin/services?incidentPage=1&incidentPageSize=5',
    view: <AdminServicesView />,
    data: services,
    loading: 'Đang kiểm tra kết nối',
    content: 'STORAGE_TIMEOUT',
  });
});

it('paginates service incidents and supports older responses with incident arrays', async () => {
  request
    .mockResolvedValueOnce(services)
    .mockResolvedValueOnce({
      ...services,
      incidents: {
        items: [{ ...incident, subsystem: 'AI', code: 'AI_TIMEOUT' }],
        total: 6,
        page: 2,
        pageSize: 5,
      },
    })
    .mockResolvedValueOnce({ ...services, incidents: [incident] })
    .mockResolvedValueOnce({ ...services, incidents: undefined, notificationChannels: [] });
  await mount(<AdminServicesView />);
  expect(host.textContent).toContain('STORAGE_TIMEOUT');
  expect(host.textContent).toContain('Kết nối tốt');
  expect(host.textContent).toContain('Mất kết nối');
  await click('Trang sau');
  expect(request).toHaveBeenLastCalledWith('/admin/services?incidentPage=2&incidentPageSize=5');
  expect(host.textContent).toContain('AI_TIMEOUT');
  expect(host.textContent).not.toContain('STORAGE_TIMEOUT');
  await click('Hiển thị 10 sự kiện mỗi trang');
  expect(request).toHaveBeenLastCalledWith('/admin/services?incidentPage=1&incidentPageSize=10');
  expect(host.textContent).toContain('STORAGE_TIMEOUT');
  await click('Kiểm tra lại');
  expect(host.textContent).toContain('Không ghi nhận sự cố kỹ thuật nào');
  expect(host.textContent).toContain('Chưa có lượt gửi thông báo');
  expect(host.querySelector('table')).toBeNull();
});
