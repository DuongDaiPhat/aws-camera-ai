// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import {
  click,
  degraded,
  expectReadRetry,
  host,
  mount,
  overview,
  request,
  setupAdminViewTest,
} from './__tests__/admin-test-fixtures';
import { AdminOverviewView } from './index';

setupAdminViewTest();

it('keeps overview data hidden on 403 and reloads it on retry', async () => {
  await expectReadRetry({
    endpoint: '/admin/overview',
    view: <AdminOverviewView onNavigate={() => {}} />,
    data: overview,
    loading: 'Đang tải tổng quan',
    content: 'Hệ thống ổn định',
  });
});

it('shows operational totals and trends, routes diagnostics, and reflects degradation after refresh', async () => {
  const navigate = vi.fn();
  request.mockResolvedValueOnce(overview).mockResolvedValueOnce(degraded);
  await mount(<AdminOverviewView onNavigate={navigate} />);
  const kpis = host.querySelector('[aria-label="Chỉ số tổng quan"]')!;
  expect(kpis.textContent).toContain('3/4 tài khoản');
  expect(kpis.textContent).toContain('2.0 GB');
  expect(host.textContent).toContain('75%');
  expect(host.querySelector('[title="2026-12-05: 6 lỗi"]')).not.toBeNull();
  await click('Xem chi tiết kỹ thuật');
  expect(navigate).toHaveBeenCalledOnce();
  expect(navigate).toHaveBeenCalledWith('admin-services');
  await click('Làm mới');
  expect(host.textContent).toContain('Có dịch vụ suy giảm');
  expect(host.querySelector('[aria-label="Chỉ số tổng quan"]')?.textContent).toContain(
    'Lỗi 24 giờ qua6',
  );
});
