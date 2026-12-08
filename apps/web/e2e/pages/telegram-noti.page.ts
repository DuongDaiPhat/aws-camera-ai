import { expect, type Locator, type Page } from '@playwright/test';
import { SidebarNav } from './sidebar-nav.page';

/**
 * Page Object Model for Cluster 5 Telegram QR / Group & FamilyView:
 * - CaregiverSettingsView -> Telegram personal QR (`join_`) & Family group QR (`grp_`)
 * - FamilyView -> Household members, emergency contacts, member Telegram QR
 */
export class TelegramNotiPage {
  readonly sidebar: SidebarNav;
  readonly personalQrButton: Locator;
  readonly checkTelegramStatusButton: Locator;
  readonly familyGroupQrButton: Locator;
  readonly personalQrPanel: Locator;
  readonly familyGroupQrPanel: Locator;
  readonly emergencyContactsSection: Locator;
  readonly addContactButton: Locator;

  constructor(private readonly page: Page) {
    this.sidebar = new SidebarNav(page);
    this.personalQrButton = page.getByRole('button', { name: 'Tạo mã QR liên kết' });
    this.checkTelegramStatusButton = page.getByRole('button', { name: 'Kiểm tra trạng thái' });
    this.familyGroupQrButton = page.getByRole('button', {
      name: /^(Gắn nhóm gia đình|Đổi nhóm gia đình)$/,
    });
    this.personalQrPanel = page.getByRole('region', {
      name: 'Quét QR để liên kết Telegram cá nhân',
    });
    this.familyGroupQrPanel = page.getByRole('region', {
      name: 'Gắn nhóm Telegram gia đình (làm 1 lần)',
    });
    this.emergencyContactsSection = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Liên hệ khẩn cấp' }) })
      .last();
    this.addContactButton = this.emergencyContactsSection.getByRole('button', {
      name: 'Thêm liên hệ',
      exact: true,
    });
  }

  async gotoTelegramSettings(): Promise<void> {
    await this.sidebar.gotoDashboard();
    await this.sidebar.goTo('settings', 'Cài đặt cảnh báo');
    await expect(this.personalQrButton).toBeVisible();
  }

  async gotoFamily(): Promise<void> {
    await this.sidebar.gotoDashboard();
    await this.sidebar.goTo('family', 'Thành viên gia đình');
    await expect(this.emergencyContactsSection).toBeVisible();
  }

  async openPersonalQr(): Promise<Locator | null> {
    const resPromise = this.page.waitForResponse(
      (res) => res.url().includes('/telegram') && res.request().method() === 'POST',
    );
    await this.personalQrButton.click();
    const res = await resPromise;
    if (res.status() === 429) {
      await expect(
        this.page.getByRole('alert').filter({ hasText: /chờ một phút|quá nhiều/i }),
      ).toBeVisible();
      return null;
    }
    expect(res.ok()).toBeTruthy();
    await expect(this.personalQrPanel).toBeVisible();
    return this.personalQrPanel;
  }

  async openFamilyGroupQr(): Promise<Locator | null> {
    const resPromise = this.page.waitForResponse(
      (res) => res.url().includes('/telegram') && res.request().method() === 'POST',
    );
    await this.familyGroupQrButton.click();
    const res = await resPromise;
    if (res.status() === 429) {
      await expect(
        this.page.getByRole('alert').filter({ hasText: /chờ một phút|quá nhiều/i }),
      ).toBeVisible();
      return null;
    }
    expect(res.ok()).toBeTruthy();
    await expect(this.familyGroupQrPanel).toBeVisible();
    return this.familyGroupQrPanel;
  }

  async expectQrPanelValid(panel: Locator, expectedPrefix: 'join_' | 'grp_'): Promise<string> {
    await expect(panel).toBeVisible();
    await expect(panel.getByText(/^Còn \d{2}:\d{2}$/)).toBeVisible();

    const fallbackDetails = panel.locator('details');
    const isOpen = await fallbackDetails.evaluate((el) => (el as HTMLDetailsElement).open);
    if (!isOpen) {
      await fallbackDetails.locator('summary').click();
    }
    const codeEl = panel.locator('code');
    await expect(codeEl).toBeVisible();
    const commandText = (await codeEl.textContent())?.trim() ?? '';
    expect(commandText).toMatch(new RegExp(`^/start ${expectedPrefix}[A-Za-z0-9_-]+$`));

    const openLink = panel.getByRole('link', { name: 'Mở Telegram ngay' });
    if ((await openLink.count()) > 0) {
      await expect(panel.locator('svg').first()).toBeVisible();
      await expect(openLink).toHaveAttribute('href', /t\.me\//);
    }
    return commandText;
  }

  async refreshQr(panel: Locator): Promise<'refreshed' | 'rate_limited'> {
    const resPromise = this.page.waitForResponse(
      (res) => res.url().includes('/telegram') && res.request().method() === 'POST',
    );
    await panel.getByRole('button', { name: 'Tạo mã mới' }).click();
    const res = await resPromise;
    if (res.status() === 429) {
      await expect(
        this.page.getByRole('alert').filter({ hasText: /chờ một phút|quá nhiều/i }),
      ).toBeVisible();
      return 'rate_limited';
    }
    expect(res.ok()).toBeTruthy();
    return 'refreshed';
  }

  async closeQr(panel: Locator): Promise<void> {
    await panel.getByRole('button', { name: 'Đóng', exact: true }).click();
    await expect(panel).toHaveCount(0);
  }
}
