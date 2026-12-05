'use client';

import { useId } from 'react';
import { X } from 'lucide-react';
import type { CurrentUser } from '@/types';
import { Icon } from '@/components/ui/Icon';
import { SlidingTabs, type SlidingTabItem } from '@/components/ui/SlidingTabs';
import styles from './sidebar.module.css';

interface SidebarProps {
  user: CurrentUser | null;
  activeNav: string;
  onSelectNav: (nav: string) => void;
  onLogout: () => void;
  unresolvedEventCount?: number;
  onlineCameraCount?: number;
  expanded: boolean;
  onToggle: () => void;
  drawer?: boolean;
}

const navigation: SlidingTabItem[] = [
  { id: 'dashboard', label: 'Tổng quan', icon: 'grid' },
  { id: 'cameras', label: 'Camera', icon: 'camera' },
  { id: 'playback', label: 'Xem lại thời gian', icon: 'history' },
  { id: 'events', label: 'Thông báo', icon: 'bell' },
  { id: 'known-faces', label: 'Người quen', icon: 'face' },
  { id: 'zones', label: 'Khu vực', icon: 'zone' },
  { id: 'wellness', label: 'Sức khỏe', icon: 'heart' },
  { id: 'settings', label: 'Cài đặt', icon: 'settings' },
  { id: 'users', label: 'Quản lý tài khoản', icon: 'users' },
];
const viewerNavigation: SlidingTabItem[] = [
  { id: 'dashboard', label: 'Trang của tôi', icon: 'grid' },
  { id: 'playback', label: 'Xem lại', icon: 'history' },
  { id: 'events', label: 'Thông báo của tôi', icon: 'bell' },
  { id: 'settings', label: 'Cài đặt cá nhân', icon: 'settings' },
];
const adminNavigation: SlidingTabItem[] = [
  { id: 'dashboard', label: 'Tổng quan hệ thống', icon: 'grid' },
  { id: 'admin-accounts', label: 'Tài khoản & Hộ gia đình', icon: 'users' },
  { id: 'admin-services', label: 'Tình trạng dịch vụ', icon: 'activity' },
  { id: 'admin-resources', label: 'Tài nguyên & Hạn mức', icon: 'layers' },
  { id: 'admin-audit', label: 'Nhật ký quản trị', icon: 'history' },
  { id: 'admin-settings', label: 'Cài đặt hệ thống', icon: 'settings' },
];
const roles: Record<string, string> = {
  ADMIN: 'Quản trị viên',
  CAREGIVER: 'Chủ hộ',
  VIEWER: 'Người xem',
  RESIDENT: 'Thành viên',
};

export function Sidebar({
  user,
  activeNav,
  onSelectNav,
  onLogout,
  unresolvedEventCount,
  onlineCameraCount,
  expanded,
  onToggle,
  drawer = false,
}: SidebarProps) {
  const navigationId = useId();
  const isViewer = user?.role === 'VIEWER';
  const caregiverNavigation = navigation
    .filter((item) => item.id !== 'users')
    .map((item) => ({
      ...item,
      label:
        item.id === 'wellness'
          ? 'Kiểm tra an toàn'
          : item.id === 'zones'
            ? 'Khu vực giám sát'
            : item.label,
    }));
  caregiverNavigation.splice(caregiverNavigation.length - 1, 0, {
    id: 'family',
    label: 'Thành viên gia đình',
    icon: 'users',
  });
  const isAdmin = user?.role === 'ADMIN';
  const baseNavigation = isAdmin
    ? adminNavigation
    : user?.role === 'CAREGIVER'
      ? caregiverNavigation
      : isViewer
        ? viewerNavigation
        : navigation.filter((item) => item.id !== 'users');
  const items = baseNavigation.map((item) => ({
    ...item,
    count:
      item.id === 'events'
        ? unresolvedEventCount || undefined
        : item.id === 'cameras'
          ? onlineCameraCount
          : undefined,
  }));
  const initials =
    user?.fullName
      ?.trim()
      .split(/\s+/)
      .slice(-2)
      .map((part) => part[0]?.toUpperCase() ?? '')
      .join('') || 'CA';

  return (
    <aside
      className={styles.sidebar}
      data-expanded={expanded}
      data-drawer={drawer}
      data-role={user?.role}
      aria-label="Thanh điều hướng"
    >
      <button
        type="button"
        className={styles.brand}
        onClick={() => onSelectNav('dashboard')}
        aria-label="Argus AI — về Tổng quan"
        title="Argus AI"
      >
        <span className={styles.brandMark}>
          <Icon name="aperture" size={30} />
        </span>
        <span className={styles.reveal}>
          <strong>Argus AI</strong>
          <small>{isAdmin ? 'Quản trị hệ thống' : 'Giám sát tại nhà'}</small>
        </span>
      </button>
      <button
        type="button"
        className={styles.toggle}
        onClick={onToggle}
        aria-expanded={drawer ? undefined : expanded}
        aria-controls={drawer ? undefined : navigationId}
        aria-label={drawer ? 'Đóng menu' : expanded ? 'Thu gọn menu' : 'Mở rộng menu'}
        title={drawer ? 'Đóng menu' : expanded ? 'Thu gọn menu' : 'Mở rộng menu'}
      >
        {drawer ? <X size={20} aria-hidden="true" /> : <Icon name="chevron" size={17} />}
      </button>
      <nav
        id={navigationId}
        className={styles.navigation}
        data-entry-navigation
        aria-label="Các trang quản lý"
      >
        <SlidingTabs
          items={items}
          value={activeNav}
          onChange={onSelectNav}
          label="Điều hướng chính"
          orientation="vertical"
          collapsed={!expanded}
        />
      </nav>
      <div className={styles.account}>
        <div className={styles.profile} title={user?.fullName || 'Tài khoản'}>
          <span className={styles.avatar} aria-hidden="true">
            {initials}
          </span>
          <span className={styles.reveal}>
            <strong>{user?.fullName || 'Tài khoản'}</strong>
            <small>{user ? roles[user.role] || 'Thành viên' : 'Đang tải…'}</small>
          </span>
        </div>
        <button
          type="button"
          className={styles.logout}
          onClick={onLogout}
          aria-label="Đăng xuất"
          title="Đăng xuất"
        >
          <Icon name="logout" size={20} />
          <span className={styles.reveal}>Đăng xuất</span>
        </button>
      </div>
    </aside>
  );
}
