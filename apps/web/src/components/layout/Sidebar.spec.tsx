import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, it, expect } from 'vitest';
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
describe('Merged sidebar navigation', () => {
  const render = (
    role: CurrentUser['role'],
    unresolvedEventCount?: number,
    onlineCameraCount?: number,
  ) =>
    renderToStaticMarkup(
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
    );
  it('shows dedicated system administration pages and hides camera/playback for ADMIN', () => {
    const html = render('ADMIN');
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
  it('keeps account management hidden for CAREGIVER', () => {
    const html = render('CAREGIVER');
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
  it('hides a zero notification badge and keeps positive counts visible', () => {
    expect(render('CAREGIVER', 0)).not.toContain('aria-label="Thông báo (0)"');
    expect(render('CAREGIVER', 3)).toContain('aria-label="Thông báo (3)"');
    expect(render('CAREGIVER', 3, 5)).toContain('aria-label="Camera (5)"');
  });
  it('shows only Viewer pages and hides Caregiver/Admin pages for VIEWER', () => {
    const html = render('VIEWER');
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
