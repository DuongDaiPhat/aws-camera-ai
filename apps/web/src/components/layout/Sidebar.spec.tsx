// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import type { CurrentUser } from '@/types';
import { Sidebar } from './Sidebar';
const user: CurrentUser = {
  id: 'user',
  fullName: 'Test',
  email: 'test@example.test',
  role: 'ADMIN',
  isActive: true,
  lastLoginAt: null,
  createdAt: '2026-11-17T00:00:00Z',
};
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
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
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(document, 'fonts');
  vi.unstubAllGlobals();
});

const render = async (
  role: CurrentUser['role'],
  unresolvedEventCount?: number,
  onlineCameraCount?: number,
) => {
  await act(async () =>
    root.render(
      <Sidebar
        expanded
        user={{ ...user, role }}
        activeNav="dashboard"
        unresolvedEventCount={unresolvedEventCount}
        onlineCameraCount={onlineCameraCount}
        onToggle={() => {}}
        onSelectNav={() => {}}
        onLogout={() => {}}
      />,
    ),
  );
  return host.innerHTML;
};
describe('Merged sidebar navigation', () => {
  it('shows dedicated system administration pages and hides camera/playback for ADMIN', async () => {
    const html = await render('ADMIN');
    for (const label of [
      'Tổng quan hệ thống',
      'Tài khoản &amp; Hộ gia đình',
      'Tình trạng dịch vụ',
      'Tài nguyên &amp; Hạn mức',
      'Nhật ký quản trị',
      'Cài đặt hệ thống',
    ]) {
      expect(html).toContain(label);
    }
    expect(html).not.toContain('Xem lại thời gian');
    expect(html).not.toContain('>Camera<');
  });
  it('keeps account management hidden for CAREGIVER', async () => {
    const html = await render('CAREGIVER');
    expect(html).toContain('Xem lại thời gian');
    expect(html).not.toContain('>Quản lý tài khoản<');
    for (const label of [
      'Tổng quan',
      'Camera',
      'Xem lại thời gian',
      'Thông báo',
      'Người quen',
      'Khu vực giám sát',
      'Kiểm tra an toàn',
      'Thành viên gia đình',
      'Cài đặt',
    ])
      expect(html).toContain(label);
  });
  it('hides a zero notification badge and keeps positive counts visible', async () => {
    expect(await render('CAREGIVER', 0)).not.toContain('aria-label="Thông báo (0)"');
    expect(await render('CAREGIVER', 3)).toContain('aria-label="Thông báo (3)"');
    expect(await render('CAREGIVER', 3, 5)).toContain('aria-label="Camera (5)"');
  });
  it('shows only Viewer pages and hides Caregiver/Admin pages for VIEWER', async () => {
    const html = await render('VIEWER');
    expect(html).toContain('Trang của tôi');
    expect(html).toContain('Xem lại');
    expect(html).toContain('Thông báo của tôi');
    expect(html).toContain('Cài đặt cá nhân');
    expect(html).not.toContain('>Camera trực tiếp<');
    expect(html).not.toContain('>Quản lý tài khoản<');
    expect(html).not.toContain('>Người quen<');
    expect(html).not.toContain('>Khu vực<');
    expect(html).not.toContain('>Sức khỏe<');
  });
});

it('routes admin menu selections and exposes close and logout actions in a drawer', async () => {
  const navigate = vi.fn();
  const close = vi.fn();
  const logout = vi.fn();
  await act(async () =>
    root.render(
      <Sidebar
        drawer
        expanded
        user={user}
        activeNav="dashboard"
        onToggle={close}
        onSelectNav={navigate}
        onLogout={logout}
      />,
    ),
  );
  const audit = [...host.querySelectorAll('button')].find(
    (btn) => btn.textContent?.trim() === 'Nhật ký quản trị',
  )!;
  const dismiss = host.querySelector<HTMLButtonElement>('[aria-label="Đóng menu"]')!;
  expect(dismiss.hasAttribute('aria-expanded')).toBe(false);
  await act(async () => audit.click());
  expect(navigate).toHaveBeenLastCalledWith('admin-audit');
  await act(async () =>
    host.querySelector<HTMLButtonElement>('[aria-label="Argus AI — về Tổng quan"]')!.click(),
  );
  expect(navigate).toHaveBeenLastCalledWith('dashboard');
  await act(async () => dismiss.click());
  expect(close).toHaveBeenCalledOnce();
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Đăng xuất"]')!.click());
  expect(logout).toHaveBeenCalledOnce();
});

it('exposes an expand control and account placeholder while identity is loading', async () => {
  await act(async () =>
    root.render(
      <Sidebar
        user={null}
        activeNav="dashboard"
        expanded={false}
        onToggle={() => {}}
        onSelectNav={() => {}}
        onLogout={() => {}}
      />,
    ),
  );
  const html = host.innerHTML;
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain('Mở rộng menu');
  expect(html).toContain('Đang tải…');
  expect(html).not.toContain('Nhật ký quản trị');
});
