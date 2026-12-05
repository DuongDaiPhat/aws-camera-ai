import { expect, type Page } from '@playwright/test';
import { openManagement } from './known-faces.page';

export class SettingsPage {
  constructor(readonly page: Page) {}
  async open(role: 'CAREGIVER' | 'VIEWER' = 'CAREGIVER') {
    await openManagement(this.page, role === 'VIEWER' ? 'Cài đặt cá nhân' : 'Cài đặt');
    await expect(
      this.page.getByRole('heading', {
        name: role === 'VIEWER' ? 'Cài đặt cá nhân' : 'Cài đặt của hộ gia đình',
        exact: true,
        level: 2,
      }),
    ).toBeVisible();
  }
  async openTelegram(kind: 'personal' | 'group') {
    await this.page
      .getByRole('button', {
        name: kind === 'personal' ? 'Tạo mã QR liên kết' : /Gắn nhóm gia đình|Đổi nhóm gia đình/,
        exact: true,
      })
      .click();
  }
  async refreshTelegramCode() {
    await this.page
      .getByRole('region', { name: /QR|Gắn nhóm Telegram/ })
      .getByRole('button', { name: 'Tạo mã mới' })
      .click();
  }
  async setAiModule(code: 'M1' | 'M2a' | 'M3' | 'M4' | 'M5', enabled: boolean) {
    const escapedCode = code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await this.page
      .getByRole('switch', { name: new RegExp('\\(' + escapedCode + '\\)$') })
      .setChecked(enabled);
  }
  rule(eventType: string) {
    return this.page.locator('[aria-labelledby="rule-title-' + eventType + '"]');
  }
  async openRule(eventType: string) {
    const rule = this.rule(eventType);
    await expect(rule).toBeVisible();
    if (await rule.evaluate((el) => el.tagName === 'DETAILS' && !el.hasAttribute('open')))
      await rule.locator('summary').click();
  }
  async saveRule(eventType: string) {
    await this.rule(eventType).getByRole('button', { name: 'Lưu thay đổi' }).click();
  }
}
