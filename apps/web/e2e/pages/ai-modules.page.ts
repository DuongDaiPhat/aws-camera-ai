import { expect, type Locator, type Page } from '@playwright/test';

export type AiModuleKey = 'm1Face' | 'm2aFall' | 'm3Fire' | 'm4Zone' | 'm5Wellness';

export const AI_MODULE_ARIA_LABELS: Record<AiModuleKey, string> = {
  m1Face: 'Bật Nhận diện khuôn mặt (M1)',
  m2aFall: 'Bật Phát hiện té ngã (M2a)',
  m3Fire: 'Bật Phát hiện cháy & khói (M3)',
  m4Zone: 'Bật Giám sát vùng cấm (M4)',
  m5Wellness: 'Bật Kiểm tra an sinh định kỳ (M5)',
};

export class AiModulesPage {
  readonly section: Locator;
  readonly heading: Locator;
  readonly saveButton: Locator;
  readonly notice: Locator;
  readonly errorAlert: Locator;

  constructor(private readonly page: Page) {
    this.section = page.locator('section[aria-labelledby="caregiver-ai-modules-title"]');
    this.heading = this.section.locator('#caregiver-ai-modules-title');
    this.saveButton = this.section.getByRole('button', { name: 'Lưu cấu hình AI', exact: true });
    this.notice = this.section.locator('[role="status"]');
    this.errorAlert = this.section.locator('[role="alert"]');
  }

  async waitForReady(): Promise<void> {
    await expect(this.heading).toBeVisible();
    await expect(this.heading).toContainText('Cấu hình module AI của hộ');
  }

  moduleSwitch(key: AiModuleKey): Locator {
    return this.section.getByRole('switch', { name: AI_MODULE_ARIA_LABELS[key] });
  }

  async isEnabled(key: AiModuleKey): Promise<boolean> {
    return this.moduleSwitch(key).isChecked();
  }

  async setModule(key: AiModuleKey, enabled: boolean): Promise<void> {
    const sw = this.moduleSwitch(key);
    await expect(sw).toBeVisible();
    const current = await sw.isChecked();
    if (current !== enabled) {
      await sw.click();
      await expect(sw).toHaveJSProperty('checked', enabled);
    }
  }

  async saveAndWaitForResponse(): Promise<void> {
    await expect(this.saveButton).toBeEnabled();
    const responsePromise = this.page.waitForResponse(
      (res) => res.url().includes('/household/ai-modules') && res.request().method() === 'PUT',
    );
    await this.saveButton.click();
    const response = await responsePromise;
    expect(response.ok()).toBe(true);
    await expect(this.notice).toContainText('Đã lưu cấu hình các module AI cho hộ gia đình.');
  }
}
