import { expect, type Page } from '@playwright/test';
import { DashboardPage } from './dashboard.page';

export class CamerasPage {
  private readonly dashboard: DashboardPage;

  constructor(private readonly page: Page) {
    this.dashboard = new DashboardPage(page);
  }

  async openCameras(): Promise<void> {
    await this.dashboard.navButton('cameras').click();
    await expect(this.dashboard.navButton('cameras')).toHaveAttribute('aria-current', 'page');
  }

  async openPlayback(expectedHeading = 'Xem lại thời gian'): Promise<void> {
    await this.dashboard.navigateTo('playback', expectedHeading);
  }

  async expectCameraVisible(name: string): Promise<void> {
    await expect(this.page.getByText(name).first()).toBeVisible();
  }
}
