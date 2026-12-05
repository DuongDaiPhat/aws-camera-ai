import { expect, type Locator, type Page } from '@playwright/test';

export class DashboardPage {
  readonly sidebar: Locator;
  readonly navRegion: Locator;
  readonly heading: Locator;

  constructor(private readonly page: Page) {
    this.sidebar = page.getByRole('complementary', { name: 'Thanh điều hướng' });
    this.navRegion = page.getByRole('navigation', { name: 'Các trang quản lý' });
    this.heading = page.getByRole('heading', { level: 1 });
  }

  async goto(): Promise<void> {
    await this.page.goto('/');
    await expect(this.sidebar).toBeVisible();
  }

  navButton(id: string): Locator {
    return this.navRegion.locator(`button[data-value="${id}"]`);
  }

  async navigateTo(id: string, expectedHeading: string): Promise<void> {
    await this.navButton(id).click();
    await expect(this.page.getByRole('heading', { level: 1, name: expectedHeading })).toBeVisible();
  }
}
