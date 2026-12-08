import { expect, type Locator, type Page } from '@playwright/test';
import { ADMIN_NAV_TITLES, SidebarNav, type AdminNavId } from './sidebar-nav.page';

export class AdminConsolePage {
  readonly sidebar: SidebarNav;
  readonly main: Locator;
  readonly bannerTitle: Locator;
  readonly errorAlert: Locator;

  // Overview
  readonly overviewRefreshButton: Locator;
  readonly overviewServiceDetailsButton: Locator;

  // Accounts & Households
  readonly householdsTab: Locator;
  readonly accountsTab: Locator;

  // Services
  readonly servicesRecheckButton: Locator;

  // Resources
  readonly saveResourcesButton: Locator;

  // Audit logs
  readonly auditSearchInput: Locator;
  readonly auditActionSelect: Locator;
  readonly auditFilterButton: Locator;
  readonly auditRefreshButton: Locator;

  // Settings
  readonly saveSettingsButton: Locator;

  constructor(private readonly page: Page) {
    this.sidebar = new SidebarNav(page);
    this.main = page.getByRole('main');
    this.bannerTitle = this.main.locator('h2').first();
    this.errorAlert = this.main.getByRole('alert');

    this.overviewRefreshButton = this.main.getByRole('button', { name: 'Làm mới', exact: true });
    this.overviewServiceDetailsButton = this.main.getByRole('button', {
      name: 'Xem chi tiết kỹ thuật',
      exact: true,
    });

    this.householdsTab = this.main.getByRole('tab', { name: 'Hộ gia đình & Hạn mức' });
    this.accountsTab = this.main.getByRole('tab', { name: 'Danh sách tài khoản & Vai trò' });

    this.servicesRecheckButton = this.main.getByRole('button', {
      name: 'Kiểm tra lại',
      exact: true,
    });

    this.saveResourcesButton = this.main.getByRole('button', {
      name: 'Lưu cấu hình hạn mức',
      exact: true,
    });

    this.auditSearchInput = this.main.getByPlaceholder('Tìm theo email, hành động, đối tượng…');
    this.auditActionSelect = this.main.locator('select');
    this.auditFilterButton = this.main.getByRole('button', { name: 'Lọc nhật ký', exact: true });
    this.auditRefreshButton = this.main.getByRole('button', { name: 'Làm mới', exact: true });

    this.saveSettingsButton = this.main.getByRole('button', {
      name: 'Lưu cài đặt hệ thống',
      exact: true,
    });
  }

  async openScreen(navId: AdminNavId, expectedBannerTitle: string): Promise<void> {
    await this.sidebar.goTo(navId, ADMIN_NAV_TITLES[navId]);
    await expect(this.bannerTitle).toHaveText(expectedBannerTitle);
  }

  async verifyOverviewScreen(): Promise<void> {
    await this.openScreen('dashboard', 'Tổng quan vận hành hệ thống');
    await expect(this.main.getByLabel('Chỉ số tổng quan')).toBeVisible();
    await expect(this.main.getByText('Tình trạng các dịch vụ')).toBeVisible();
    await expect(this.overviewRefreshButton).toBeVisible();
    await expect(this.overviewServiceDetailsButton).toBeVisible();
  }

  async verifyAccountsScreen(): Promise<void> {
    await this.openScreen('admin-accounts', 'Tài khoản & Hộ gia đình');
    await expect(this.householdsTab).toHaveAttribute('aria-selected', 'true');
    await this.accountsTab.click();
    await expect(this.accountsTab).toHaveAttribute('aria-selected', 'true');
    await this.householdsTab.click();
    await expect(this.householdsTab).toHaveAttribute('aria-selected', 'true');
  }

  async verifyServicesScreen(): Promise<void> {
    await this.openScreen('admin-services', 'Tình trạng dịch vụ & Chẩn đoán kỹ thuật');
    await expect(this.main.getByText('Kết nối thành phần lõi')).toBeVisible();
    await expect(this.servicesRecheckButton).toBeVisible();
  }

  async verifyResourcesScreen(): Promise<void> {
    await this.openScreen('admin-resources', 'Tài nguyên & Hạn mức hệ thống');
    await expect(this.main.getByText('Giới hạn mặc định cho hộ gia đình mới')).toBeVisible();
    await expect(this.saveResourcesButton).toBeVisible();
  }

  async verifyAuditLogsScreen(): Promise<void> {
    await this.openScreen('admin-audit', 'Nhật ký quản trị');
    await expect(this.auditSearchInput).toBeVisible();
    await expect(this.auditActionSelect).toBeVisible();
    await expect(this.auditFilterButton).toBeVisible();
    await expect(this.auditRefreshButton).toBeVisible();
  }

  async verifySettingsScreen(): Promise<void> {
    await this.openScreen('admin-settings', 'Cài đặt hệ thống');
    await expect(this.main.getByText('Cấu hình tích hợp hiện tại')).toBeVisible();
    await expect(this.main.getByText('Chính sách đăng nhập & Giới hạn kỹ thuật')).toBeVisible();
    await expect(this.saveSettingsButton).toBeVisible();
  }
}
