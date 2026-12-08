import { expect, type Locator, type Page } from '@playwright/test';
import { SidebarNav } from './sidebar-nav.page';

export interface WellnessScheduleFormData {
  residentUserId: string;
  name: string;
  checkAt?: string;
  lookbackHours?: number;
  graceSeconds?: number;
  isEnabled?: boolean;
}

/**
 * Page Object Model for Cluster 5 M5 Wellness (`WellnessView`).
 */
export class WellnessPage {
  readonly sidebar: SidebarNav;
  readonly root: Locator;
  readonly form: Locator;
  readonly residentSelect: Locator;
  readonly nameInput: Locator;
  readonly checkAtInput: Locator;
  readonly timezoneInput: Locator;
  readonly lookbackInput: Locator;
  readonly graceSecondsInput: Locator;
  readonly enabledCheckbox: Locator;
  readonly saveButton: Locator;
  readonly cancelEditButton: Locator;
  readonly schedulesPanel: Locator;
  readonly checksPanel: Locator;

  constructor(private readonly page: Page) {
    this.sidebar = new SidebarNav(page);
    this.root = page.locator(
      'section[aria-label="Kiểm tra an toàn"], section[aria-label="Kiểm tra sức khỏe"]',
    );
    this.form = this.root.locator('form');
    this.residentSelect = this.form.getByLabel('Người được giám sát');
    this.nameInput = this.form.getByLabel('Tên lịch');
    this.checkAtInput = this.form.getByLabel('Giờ kiểm tra');
    this.timezoneInput = this.form.getByLabel('Múi giờ');
    this.lookbackInput = this.form.getByLabel('Khoảng theo dõi (giờ)');
    this.graceSecondsInput = this.form.getByLabel('Thời gian phản hồi (giây)');
    this.enabledCheckbox = this.form.getByLabel('Bật lịch (cần liên kết Telegram)');
    this.saveButton = this.form.getByRole('button', { name: 'Lưu lịch', exact: true });
    this.cancelEditButton = this.form.getByRole('button', { name: 'Hủy sửa', exact: true });
    this.schedulesPanel = this.root
      .locator('div')
      .filter({ has: page.getByRole('heading', { name: 'Lịch kiểm tra', exact: true }) })
      .first();
    this.checksPanel = this.root
      .locator('div')
      .filter({ has: page.getByRole('heading', { name: 'Yêu cầu và lịch sử', exact: true }) })
      .first();
  }

  async goto(): Promise<void> {
    await this.sidebar.gotoDashboard();
    await this.sidebar.goTo('wellness', /Kiểm tra (an toàn|sức khỏe)/);
    await expect(this.root).toBeVisible();
    await expect(this.root.getByText('Đang tải lịch và yêu cầu…')).toHaveCount(0);
  }

  async getAvailableResidentValues(): Promise<string[]> {
    const options = this.residentSelect.locator('option');
    const count = await options.count();
    const values: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const val = await options.nth(i).getAttribute('value');
      if (val) values.push(val);
    }
    return values;
  }

  scheduleCard(name: string): Locator {
    return this.schedulesPanel
      .locator('article')
      .filter({ has: this.page.getByRole('heading', { name, exact: true }) });
  }

  async createSchedule(data: WellnessScheduleFormData): Promise<void> {
    await this.residentSelect.selectOption(data.residentUserId);
    await this.nameInput.fill(data.name);
    if (data.checkAt) {
      await this.checkAtInput.fill(data.checkAt);
    }
    if (data.lookbackHours !== undefined) {
      await this.lookbackInput.fill(String(data.lookbackHours));
    }
    if (data.graceSeconds !== undefined) {
      await this.graceSecondsInput.fill(String(data.graceSeconds));
    }
    if (data.isEnabled !== undefined) {
      const checked = await this.enabledCheckbox.isChecked();
      if (checked !== data.isEnabled) {
        await this.enabledCheckbox.click();
      }
    }

    const resPromise = this.page.waitForResponse(
      (res) => res.url().includes('/wellness-schedules') && res.request().method() === 'POST',
    );
    await this.saveButton.click();
    const res = await resPromise;
    expect(res.ok()).toBeTruthy();
    await expect(this.scheduleCard(data.name)).toBeVisible();
  }

  async updateScheduleName(oldName: string, newName: string): Promise<void> {
    const card = this.scheduleCard(oldName);
    await expect(card).toBeVisible();
    await card.getByRole('button', { name: 'Sửa', exact: true }).click();
    await expect(this.cancelEditButton).toBeVisible();
    await this.nameInput.fill(newName);

    const resPromise = this.page.waitForResponse(
      (res) => res.url().includes('/wellness-schedules/') && res.request().method() === 'PATCH',
    );
    await this.saveButton.click();
    const res = await resPromise;
    expect(res.ok()).toBeTruthy();
    await expect(this.scheduleCard(newName)).toBeVisible();
  }

  async toggleSchedule(name: string): Promise<void> {
    const card = this.scheduleCard(name);
    await expect(card).toBeVisible();
    const resPromise = this.page.waitForResponse(
      (res) => res.url().includes('/wellness-schedules/') && res.request().method() === 'PATCH',
    );
    await card.getByRole('button', { name: /^(Tắt|Bật)$/ }).click();
    const res = await resPromise;
    expect(res.ok()).toBeTruthy();
  }

  async deleteScheduleIfPresent(name: string): Promise<void> {
    const card = this.scheduleCard(name);
    if ((await card.count()) === 0) return;
    const resPromise = this.page.waitForResponse(
      (res) => res.url().includes('/wellness-schedules/') && res.request().method() === 'DELETE',
    );
    await card.getByRole('button', { name: 'Xóa', exact: true }).click();
    const res = await resPromise;
    expect(res.ok()).toBeTruthy();
    await expect(card).toHaveCount(0);
  }
}
