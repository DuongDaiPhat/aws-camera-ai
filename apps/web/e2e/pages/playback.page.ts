import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Page Object Model for Playback (`PlaybackView`, `ArchiveChannels`,
 * `ArchiveTimeline`, `ArchiveTransport`, `PlaybackPlayer`, and `TopHeader` week calendar).
 */
export class PlaybackPage {
  readonly channelsAside: Locator;
  readonly channelSearchInput: Locator;
  readonly monitorRegion: Locator;
  readonly transportBar: Locator;
  readonly timelineSection: Locator;
  readonly weekCalendar: Locator;
  readonly refreshButton: Locator;
  readonly playPauseButton: Locator;
  readonly stepForward10sButton: Locator;
  readonly stepBack10sButton: Locator;
  readonly nextSegmentButton: Locator;
  readonly prevSegmentButton: Locator;
  readonly speedSelect: Locator;

  constructor(private readonly page: Page) {
    this.channelsAside = page.getByLabel('Kênh camera xem lại');
    this.channelSearchInput = page.getByLabel('Tìm camera xem lại');
    this.monitorRegion = page.getByRole('region', { name: 'Màn hình xem lại camera' });
    this.transportBar = page.getByLabel('Điều khiển xem lại');
    this.timelineSection = page.getByLabel('Dòng thời gian bản ghi');
    this.weekCalendar = page.getByRole('region', { name: 'Lịch tuần' });
    this.refreshButton = page.getByRole('button', { name: 'Cập nhật dữ liệu bản ghi' });
    this.playPauseButton = page.getByRole('button', { name: /Phát bản ghi|Tạm dừng/ });
    this.stepForward10sButton = page.getByRole('button', { name: 'Tiến 10 giây' });
    this.stepBack10sButton = page.getByRole('button', { name: 'Lùi 10 giây' });
    this.nextSegmentButton = page.getByRole('button', { name: 'Khoảng có dữ liệu tiếp theo' });
    this.prevSegmentButton = page.getByRole('button', { name: 'Khoảng có dữ liệu trước' });
    this.speedSelect = page.getByLabel('Tốc độ xem lại');
  }

  /** Verifies that the playback monitor, channel panel, and transport controls are visible. */
  async expectLoaded(): Promise<void> {
    await expect(this.monitorRegion).toBeVisible({ timeout: 20_000 });
    await expect(this.channelsAside).toBeVisible({ timeout: 15_000 });
    await expect(this.transportBar).toBeVisible();
  }

  /** Returns the channel visibility checkbox (`Hiển thị <cameraName>`). */
  channelCheckbox(cameraName: string): Locator {
    return this.page.getByRole('checkbox', { name: `Hiển thị ${cameraName}` });
  }

  /** Navigates back one week in `TopHeader` week calendar and selects a day number (e.g. `5`). */
  async selectPreviousWeekDay(dayOfMonth: string): Promise<void> {
    const prevWeekButton = this.weekCalendar.getByRole('button', { name: 'Tuần trước' });
    await expect(prevWeekButton).toBeVisible();
    await prevWeekButton.click();

    const dayMatcher = new RegExp(`,\\s*${dayOfMonth}\\s+tháng`, 'i');
    const dayButton = this.weekCalendar.getByRole('button', { name: dayMatcher }).first();
    await expect(dayButton).toBeVisible({ timeout: 10_000 });

    const responsePromise = this.page.waitForResponse(
      (res) =>
        res.url().includes('/playback/cameras/') &&
        res.url().includes('/recordings') &&
        res.request().method() === 'GET',
    );
    await dayButton.click();
    const res = await responsePromise;
    expect(res.ok()).toBeTruthy();
  }

  /** Changes timeline zoom range (`Cả ngày`, `6 giờ`, `1 giờ`, `15 phút`). */
  async setTimelineZoom(label: 'Cả ngày' | '6 giờ' | '1 giờ' | '15 phút'): Promise<void> {
    const button = this.timelineSection.getByRole('button', { name: label, exact: true });
    await expect(button).toBeVisible();
    await button.click();
    await expect(button).toHaveAttribute('aria-pressed', 'true');
  }
}
