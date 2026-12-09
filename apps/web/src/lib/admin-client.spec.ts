import { beforeEach, expect, it, vi } from 'vitest';
import { apiFetch } from './api-client';
import { fetchAdminAuditLogs, fetchAdminServices, formatBytes } from './admin-client';

vi.mock('./api-client', () => ({ apiFetch: vi.fn() }));

beforeEach(() => vi.clearAllMocks());

it('bỏ qua tham số truy vấn dịch vụ và nhật ký rỗng đồng thời giữ nguyên bộ lọc phân trang tường minh', async () => {
  await fetchAdminServices();
  await fetchAdminServices({ incidentPageSize: 10 });
  await fetchAdminAuditLogs({});
  await fetchAdminAuditLogs({ pageSize: 5, search: 'audit+review@example.test' });
  expect(vi.mocked(apiFetch).mock.calls).toEqual([
    ['/admin/services'],
    ['/admin/services?incidentPageSize=10'],
    ['/admin/audit-logs'],
    ['/admin/audit-logs?pageSize=5&search=audit%2Breview%40example.test'],
  ]);
});

it.each([
  [0, '0 B'],
  [-1, '0 B'],
  [Infinity, '0 B'],
  [1023, '1023 B'],
  [1024, '1.0 KB'],
  [1024 ** 3 * 101, '101 GB'],
  [1024 ** 5, '1024 TB'],
])('định dạng dung lượng lưu trữ quản trị %s byte thành %s', (bytes, display) => {
  expect(formatBytes(bytes)).toBe(display);
});
