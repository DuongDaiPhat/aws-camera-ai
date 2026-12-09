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
  resources,
  setField,
  setupAdminViewTest,
} from './__tests__/admin-test-fixtures';
import { AdminResourcesView } from './index';

setupAdminViewTest();

it('ẩn dữ liệu tài nguyên khi gặp lỗi 403 và tải lại khi thử lại', async () => {
  await expectReadRetry({
    endpoint: '/admin/resources',
    view: <AdminResourcesView />,
    data: resources,
    loading: 'Đang tải thông tin tài nguyên',
    content: '2.0 GB / 100 GB',
  });
});

it('kiểm tra hợp lệ các mức thời gian lưu trữ, giữ lại chỉnh sửa bị từ chối và tải lại giá trị mặc định đã lưu', async () => {
  request.mockResolvedValueOnce(resources);
  await mount(<AdminResourcesView />);
  const widths = Array.from(
    host.querySelectorAll<HTMLElement>('td [style*="width"]'),
    (node) => node.style.width,
  );
  expect(widths).toEqual(['2%', '100%', '0%']);
  const [cameras, storage, retention, tiers] = host.querySelectorAll('input');
  await act(async () => setField(tiers, '0, 366, 1.5, invalid'));
  await click('Lưu cấu hình hạn mức');
  expect(request).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain('Cần ít nhất 1 mức thời gian lưu hợp lệ');
  await act(async () => {
    setField(cameras, '16');
    setField(storage, '256');
    setField(retention, '45');
    setField(tiers, ' 1, 7, 45, 365, 366, 2.5, x');
  });
  const write = deferred();
  request.mockReturnValueOnce(write.promise);
  await click('Lưu cấu hình hạn mức');
  expect(button('Đang lưu…').disabled).toBe(true);
  expect(request).toHaveBeenLastCalledWith('/admin/resources', {
    method: 'PATCH',
    body: '{"defaultMaxCameras":16,"defaultStorageQuotaGb":256,"defaultRetentionDays":45,"allowedRetentionDays":[1,7,45,365]}',
  });
  await act(async () => write.reject(new Error('Resource conflict')));
  expect(host.textContent).toContain('Resource conflict');
  expect(host.textContent).not.toContain('Đã cập nhật giới hạn');
  expect(tiers.value).toContain('366');
  request.mockResolvedValueOnce({}).mockResolvedValueOnce({
    ...resources,
    defaults: {
      defaultMaxCameras: 16,
      defaultStorageQuotaGb: 256,
      defaultRetentionDays: 45,
      allowedRetentionDays: [1, 7, 45, 365],
    },
  });
  await click('Lưu cấu hình hạn mức');
  expect(request).toHaveBeenLastCalledWith('/admin/resources');
  expect(host.textContent).toContain('Đã cập nhật giới hạn');
  expect(host.querySelector<HTMLInputElement>('input[type="text"]')?.value).toBe('1, 7, 45, 365');
});
