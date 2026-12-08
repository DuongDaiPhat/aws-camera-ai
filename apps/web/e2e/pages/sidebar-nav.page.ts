import { expect, type Locator, type Page } from '@playwright/test';

export type CaregiverNavId =
  | 'dashboard'
  | 'cameras'
  | 'playback'
  | 'events'
  | 'known-faces'
  | 'zones'
  | 'wellness'
  | 'family'
  | 'settings';

export type ViewerNavId = 'dashboard' | 'playback' | 'events' | 'settings';

export type AdminNavId =
  | 'dashboard'
  | 'admin-accounts'
  | 'admin-services'
  | 'admin-resources'
  | 'admin-audit'
  | 'admin-settings';

export type NavId = CaregiverNavId | ViewerNavId | AdminNavId | 'users';

export const CAREGIVER_NAV_TITLES: Record<CaregiverNavId, string> = {
  dashboard: 'Tổng quan',
  cameras: 'Camera trực tiếp',
  playback: 'Xem lại thời gian',
  events: 'Thông báo',
  'known-faces': 'Người quen',
  zones: 'Khu vực giám sát',
  wellness: 'Kiểm tra sức khỏe',
  family: 'Thành viên gia đình',
  settings: 'Cài đặt cảnh báo',
};

export const VIEWER_NAV_TITLES: Record<ViewerNavId, string> = {
  dashboard: 'Trang của tôi',
  playback: 'Xem lại',
  events: 'Thông báo của tôi',
  settings: 'Cài đặt cá nhân',
};

export const ADMIN_NAV_TITLES: Record<AdminNavId, string> = {
  dashboard: 'Tổng quan hệ thống',
  'admin-accounts': 'Tài khoản & Hộ gia đình',
  'admin-services': 'Tình trạng dịch vụ',
  'admin-resources': 'Tài nguyên & Hạn mức',
  'admin-audit': 'Nhật ký quản trị',
  'admin-settings': 'Cài đặt hệ thống',
};

/**
 * Page Object Model for the Dashboard Sidebar navigation.
 *
 * IMPORTANT: DashboardView switches screens via React state (`activeNav`),
 * NOT via Next.js URL routes. Always navigate through `SidebarNav.goTo(...)`
 * instead of `page.goto('/zones')` or `page.goto('/cameras')`.
 */
export class SidebarNav {
  readonly sidebar: Locator;
  readonly navRegion: Locator;
  readonly brandButton: Locator;
  readonly toggleButton: Locator;
  readonly logoutButton: Locator;
  readonly heading: Locator;

  constructor(
    private readonly page: Page,
    options?: { drawer?: boolean },
  ) {
    const isDrawer = options?.drawer ?? false;
    this.sidebar = page.locator(
      `aside[aria-label="Thanh điều hướng"][data-drawer="${String(isDrawer)}"]`,
    );
    this.navRegion = this.sidebar.getByRole('navigation', { name: 'Các trang quản lý' });
    this.brandButton = this.sidebar.getByRole('button', { name: 'Argus AI — về Tổng quan' });
    this.toggleButton = this.sidebar.getByRole('button', {
      name: /^(Thu gọn menu|Mở rộng menu|Đóng menu)$/,
    });
    this.logoutButton = this.sidebar.getByRole('button', { name: 'Đăng xuất', exact: true });
    this.heading = page.getByRole('heading', { level: 1 });
  }

  async waitForReady(): Promise<void> {
    await expect(this.sidebar).toBeVisible();
    await expect(this.sidebar).toHaveAttribute('data-role', /^(ADMIN|CAREGIVER|VIEWER|RESIDENT)$/);
  }

  async gotoDashboard(): Promise<void> {
    await this.page.goto('/');
    await this.waitForReady();
  }

  navButton(id: NavId): Locator {
    return this.navRegion.locator(`button[data-value="${id}"]`);
  }

  async goTo(id: NavId, expectedHeading?: string | RegExp): Promise<void> {
    const button = this.navButton(id);
    await expect(button).toBeVisible();
    await button.click();
    await expect(button).toHaveAttribute('aria-current', 'page');
    if (expectedHeading) {
      await expect(this.heading).toContainText(expectedHeading);
    }
  }

  async expectRole(role: 'ADMIN' | 'CAREGIVER' | 'VIEWER' | 'RESIDENT'): Promise<void> {
    await expect(this.sidebar).toHaveAttribute('data-role', role);
  }

  async expectVisibleNavIds(ids: readonly NavId[]): Promise<void> {
    for (const id of ids) {
      await expect(this.navButton(id)).toBeVisible();
    }
  }

  async expectHiddenNavIds(ids: readonly NavId[]): Promise<void> {
    for (const id of ids) {
      await expect(this.navButton(id)).toHaveCount(0);
    }
  }

  async expand(): Promise<void> {
    const expanded = await this.sidebar.getAttribute('data-expanded');
    if (expanded !== 'true') {
      await this.toggleButton.click();
      await expect(this.sidebar).toHaveAttribute('data-expanded', 'true');
    }
  }

  async collapse(): Promise<void> {
    const expanded = await this.sidebar.getAttribute('data-expanded');
    if (expanded === 'true') {
      await this.toggleButton.click();
      await expect(this.sidebar).toHaveAttribute('data-expanded', 'false');
    }
  }

  async logout(): Promise<void> {
    await this.logoutButton.click();
    await this.page.waitForURL((url) => url.pathname === '/login', { timeout: 20_000 });
  }
}
