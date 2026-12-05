import { expect, type Locator, type Page } from '@playwright/test';
import { DashboardPage } from './dashboard.page';

export class EventsPage {
  private readonly dashboard: DashboardPage;
  readonly dialog: Locator;

  constructor(private readonly page: Page) {
    this.dashboard = new DashboardPage(page);
    this.dialog = page.getByRole('dialog');
  }

  async openFromSidebar(expectedHeading = 'Thông báo'): Promise<void> {
    await this.dashboard.navigateTo('events', expectedHeading);
  }

  async expectEventVisible(text: string): Promise<void> {
    await expect(this.page.getByText(text).first()).toBeVisible();
  }
}
