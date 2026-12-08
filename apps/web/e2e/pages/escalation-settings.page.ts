import { expect, type Locator, type Page } from '@playwright/test';
import { SidebarNav } from './sidebar-nav.page';

export interface EscalationRuleValues {
  tWaitSeconds: string;
  highWaitSeconds: string | null;
  tLow: string | null;
  tHigh: string | null;
}

/**
 * Page Object Model for Cluster 5 Settings:
 * - EscalationRulesSection / EscalationRuleCard / EscalationWaitControl
 * - AlertDeliverySettings (Email & Phone/SMS)
 */
export class EscalationSettingsPage {
  readonly sidebar: SidebarNav;
  readonly alertDeliverySection: Locator;
  readonly emailCard: Locator;
  readonly phoneCard: Locator;
  readonly emailEnabledCheckbox: Locator;
  readonly emailInput: Locator;
  readonly saveEmailButton: Locator;
  readonly phoneInput: Locator;
  readonly savePhoneButton: Locator;
  readonly rulesSection: Locator;

  constructor(private readonly page: Page) {
    this.sidebar = new SidebarNav(page);
    this.alertDeliverySection = page.locator('section[aria-label="Kênh nhận cảnh báo cá nhân"]');
    this.emailCard = this.alertDeliverySection
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Email', exact: true }) });
    this.phoneCard = this.alertDeliverySection
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Cuộc gọi và SMS', exact: true }) });
    this.emailEnabledCheckbox = this.emailCard.locator('input[name="emailEnabled"]');
    this.emailInput = this.emailCard.locator('input[name="email"]');
    this.saveEmailButton = this.emailCard.getByRole('button', {
      name: 'Lưu cài đặt email',
      exact: true,
    });
    this.phoneInput = this.phoneCard.locator('input[name="phone"]');
    this.savePhoneButton = this.phoneCard.getByRole('button', {
      name: 'Lưu cài đặt điện thoại',
      exact: true,
    });
    this.rulesSection = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Quy tắc cảnh báo của hộ', exact: true }) })
      .last();
  }

  async gotoCaregiverSettings(): Promise<void> {
    await this.sidebar.gotoDashboard();
    await this.sidebar.goTo('settings', 'Cài đặt cảnh báo');
    await expect(this.alertDeliverySection).toBeVisible();
  }

  async gotoViewerSettings(): Promise<void> {
    await this.sidebar.gotoDashboard();
    await this.sidebar.goTo('settings', 'Cài đặt cá nhân');
    await expect(this.alertDeliverySection).toBeVisible();
  }

  async waitForRulesLoaded(): Promise<void> {
    await expect(this.rulesSection).toBeVisible();
    await expect(
      this.rulesSection.locator('[aria-labelledby^="rule-title-"]').first(),
    ).toBeVisible();
  }

  async getAllRuleEventTypes(): Promise<string[]> {
    await this.waitForRulesLoaded();
    const cards = this.rulesSection.locator('[aria-labelledby^="rule-title-"]');
    const count = await cards.count();
    const types: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const attr = await cards.nth(i).getAttribute('aria-labelledby');
      if (attr?.startsWith('rule-title-')) {
        types.push(attr.replace('rule-title-', ''));
      }
    }
    return types;
  }

  ruleCard(eventType: string): Locator {
    return this.page.locator(`[aria-labelledby="rule-title-${eventType}"]`);
  }

  async expandRule(eventType: string): Promise<Locator> {
    const card = this.ruleCard(eventType);
    await expect(card).toBeVisible();
    const tagName = await card.evaluate((el) => el.tagName.toLowerCase());
    if (tagName === 'details') {
      const isOpen = await card.evaluate((el) => (el as HTMLDetailsElement).open);
      if (!isOpen) {
        await card.locator('summary').first().click();
        await expect(card).toHaveAttribute('open', '');
      }
    }
    return card;
  }

  tWaitInput(eventType: string): Locator {
    return this.page.locator(`#tWait-${eventType}`);
  }

  highWaitInput(eventType: string): Locator {
    return this.page.locator(`#tWait-${eventType}-high`);
  }

  tLowInput(eventType: string): Locator {
    return this.page.locator(`#tLow-${eventType}`);
  }

  tHighInput(eventType: string): Locator {
    return this.page.locator(`#tHigh-${eventType}`);
  }

  saveRuleButton(eventType: string): Locator {
    return this.ruleCard(eventType).getByRole('button', { name: 'Lưu thay đổi', exact: true });
  }

  cancelRuleButton(eventType: string): Locator {
    return this.ruleCard(eventType).getByRole('button', { name: 'Hủy', exact: true });
  }

  async readRuleValues(eventType: string): Promise<EscalationRuleValues> {
    await this.expandRule(eventType);
    const tWaitSeconds = await this.tWaitInput(eventType).inputValue();
    const highInput = this.highWaitInput(eventType);
    const highWaitSeconds = (await highInput.count()) > 0 ? await highInput.inputValue() : null;
    const lowInput = this.tLowInput(eventType);
    const tLow = (await lowInput.count()) > 0 ? await lowInput.inputValue() : null;
    const tHighEl = this.tHighInput(eventType);
    const tHigh = (await tHighEl.count()) > 0 ? await tHighEl.inputValue() : null;
    return { tWaitSeconds, highWaitSeconds, tLow, tHigh };
  }

  async saveRuleAndWait(eventType: string): Promise<void> {
    const responsePromise = this.page.waitForResponse(
      (res) => res.url().includes('/escalation-rules') && res.request().method() === 'PUT',
    );
    await this.saveRuleButton(eventType).click();
    const response = await responsePromise;
    expect(response.ok()).toBeTruthy();
    await expect(this.ruleCard(eventType).locator('[role="status"]')).toBeVisible();
  }

  async waitForEmailFormLoaded(): Promise<void> {
    await expect(this.emailCard).toBeVisible();
    await expect(this.saveEmailButton).toBeVisible();
  }

  async waitForPhoneFormLoaded(): Promise<void> {
    await expect(this.phoneCard).toBeVisible();
    await expect(this.savePhoneButton).toBeVisible();
  }
}
