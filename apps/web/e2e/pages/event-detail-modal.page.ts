import { expect, type Locator, type Page } from '@playwright/test';

/**
 * Page Object Model for `EventDetailModal`, `EventEvidenceViewer`,
 * `FireEventSummary`, `FireEvidenceSection`, `EventNotifications`, and `EventDetailFooter`.
 */
export class EventDetailModalPage {
  readonly dialog: Locator;
  readonly title: Locator;
  readonly closeButton: Locator;
  readonly mandatoryBadge: Locator;
  readonly loadingNotice: Locator;
  readonly errorBanner: Locator;
  readonly retryDetailButton: Locator;
  readonly actionErrorBanner: Locator;

  // Evidence Viewer
  readonly evidenceSection: Locator;
  readonly snapshotTabButton: Locator;
  readonly videoTabButton: Locator;
  readonly reloadEvidenceButton: Locator;
  readonly snapshotImage: Locator;
  readonly snapshotEmptyText: Locator;
  readonly fireBoxesSvg: Locator;
  readonly recordingSection: Locator;

  // Fire Intel & Notifications
  readonly fireSummarySection: Locator;
  readonly fireEvidenceSection: Locator;
  readonly notificationsHeading: Locator;
  readonly technicalDetailsSummary: Locator;

  // Footer Actions
  readonly noteInput: Locator;
  readonly emergencyCallLink: Locator;
  readonly falseAlarmButton: Locator;
  readonly reviewedButton: Locator;
  readonly confirmOkButton: Locator;
  readonly confirmHelpButton: Locator;
  readonly closeEmergencyButton: Locator;
  readonly escalatedStatusBadge: Locator;
  readonly resolvedStatusBadge: Locator;
  readonly closedStatusBadge: Locator;

  constructor(private readonly page: Page) {
    this.dialog = page.locator('[role="dialog"][aria-labelledby="modal-title"]');
    this.title = this.dialog.locator('#modal-title');
    this.closeButton = this.dialog.getByRole('button', { name: 'Đóng', exact: true });
    this.mandatoryBadge = this.dialog.getByText('Bắt buộc xử lý', { exact: true });
    this.loadingNotice = this.dialog
      .getByRole('status')
      .filter({ hasText: 'Đang tải chi tiết sự kiện' });
    this.errorBanner = this.dialog.getByRole('alert').filter({ hasText: /Thử tải lại/ });
    this.retryDetailButton = this.dialog.getByRole('button', { name: 'Thử tải lại' });
    this.actionErrorBanner = this.dialog.getByRole('alert').filter({
      hasText: /xử lý|trạng thái|Có lỗi xảy ra/,
    });

    this.evidenceSection = this.dialog.locator('section[aria-label="Ảnh và video bằng chứng"]');
    this.snapshotTabButton = this.evidenceSection.getByRole('button', { name: 'Ảnh khoanh vùng' });
    this.videoTabButton = this.evidenceSection.getByRole('button', { name: 'Xem video diễn biến' });
    this.reloadEvidenceButton = this.evidenceSection.getByRole('button', {
      name: 'Tải lại bằng chứng',
    });
    this.snapshotImage = this.evidenceSection.locator('img[alt^="Ảnh chụp sự kiện"]');
    this.snapshotEmptyText = this.evidenceSection.locator('p');
    this.fireBoxesSvg = this.evidenceSection.locator(
      'svg[role="img"][aria-label="Vị trí lửa trên ảnh bằng chứng"]',
    );
    this.recordingSection = this.dialog.locator('section[aria-label="Video diễn biến sự kiện"]');

    this.fireSummarySection = this.dialog.locator('section[aria-label="Thông tin sự kiện"]');
    this.fireEvidenceSection = this.dialog.locator('section[aria-label="Bằng chứng lửa"]');
    this.notificationsHeading = this.dialog.getByRole('heading', { name: 'Kênh thông báo khẩn' });
    this.technicalDetailsSummary = this.dialog.getByText('Thông tin phân tích và lịch sử xử lý');

    this.noteInput = this.dialog.getByRole('textbox', { name: 'Ghi chú xử lý' });
    this.emergencyCallLink = this.dialog.locator('a[href="tel:114"]');
    this.falseAlarmButton = this.dialog.getByRole('button', { name: /báo động giả/i });
    this.reviewedButton = this.dialog.getByRole('button', {
      name: 'Đã xem cảnh báo, tiếp tục xử lý',
    });
    this.confirmOkButton = this.dialog.getByRole('button', { name: /Tôi ổn \(An toàn\)/ });
    this.confirmHelpButton = this.dialog.getByRole('button', {
      name: /Cần giúp đỡ \(Leo thang\)/,
    });
    this.closeEmergencyButton = this.dialog.getByRole('button', { name: /Đóng sự kiện khẩn cấp/ });
    this.escalatedStatusBadge = this.dialog.locator('[class*="statusUrgentBadge"]');
    this.resolvedStatusBadge = this.dialog
      .locator('[class*="statusDoneBadge"]')
      .filter({ hasText: 'Đã xác nhận an toàn' });
    this.closedStatusBadge = this.dialog
      .locator('[class*="statusDoneBadge"]')
      .filter({ hasText: 'Sự kiện khẩn cấp đã được đóng' });
  }

  async waitForOpen(expectedTitle?: string | RegExp): Promise<void> {
    await expect(this.dialog).toBeVisible();
    if (expectedTitle) {
      await expect(this.title).toContainText(expectedTitle);
    }
    await expect(this.loadingNotice).toHaveCount(0);
  }

  async expectSnapshotLoaded(): Promise<void> {
    await expect(this.snapshotImage).toBeVisible();
    await expect
      .poll(
        async () =>
          this.snapshotImage.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0),
        { message: 'Expected S3 presigned snapshot <img> to finish loading with naturalWidth > 0' },
      )
      .toBe(true);
  }

  async switchToVideoTab(): Promise<void> {
    await expect(this.videoTabButton).toBeVisible();
    await this.videoTabButton.click();
    await expect(this.videoTabButton).toHaveAttribute('aria-pressed', 'true');
    await expect(this.recordingSection).toBeVisible();
  }

  async fillNote(note: string): Promise<void> {
    await expect(this.noteInput).toBeVisible();
    await this.noteInput.fill(note);
  }

  async closeEmergency(note?: string): Promise<void> {
    if (note) {
      await this.fillNote(note);
    }
    await expect(this.closeEmergencyButton).toBeEnabled();
    await this.closeEmergencyButton.click();
    await expect(this.dialog).toBeHidden();
  }

  async confirmOk(note?: string): Promise<void> {
    if (note) {
      await this.fillNote(note);
    }
    await expect(this.confirmOkButton).toBeEnabled();
    await this.confirmOkButton.click();
    await expect(this.dialog).toBeHidden();
  }

  async closeModal(): Promise<void> {
    await expect(this.closeButton).toBeVisible();
    await this.closeButton.click();
    await expect(this.dialog).toBeHidden();
  }

  async isOpen(): Promise<boolean> {
    return this.dialog.isVisible();
  }
}
