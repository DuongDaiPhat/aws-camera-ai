import { expect, type Locator, type Page } from '@playwright/test';
import { CAREGIVER_NAV_TITLES, type SidebarNav, VIEWER_NAV_TITLES } from './sidebar-nav.page';

export class FaceTrackingPage {
  readonly notificationPanel: Locator;
  readonly typeFilterTrigger: Locator;
  readonly typeFilterListbox: Locator;
  readonly historyToggleButton: Locator;
  readonly notificationRows: Locator;
  readonly notificationLoading: Locator;
  readonly notificationEmpty: Locator;

  readonly eventsSection: Locator;
  readonly eventCards: Locator;
  readonly eventsLoading: Locator;

  readonly detailDialog: Locator;
  readonly detailHeading: Locator;
  readonly closeDetailButton: Locator;

  readonly viewModeGroup: Locator;
  readonly listModeButton: Locator;
  readonly gridModeButton: Locator;
  readonly cameraItems: Locator;
  readonly debugToggleButton: Locator;
  readonly personBoundaryButton: Locator;
  readonly zoneBoundaryButton: Locator;
  readonly gridToolbar: Locator;
  readonly osdToggleButton: Locator;
  readonly aiBoxToggleButton: Locator;
  readonly liveAnnotationSvg: Locator;
  readonly personBoxes: Locator;
  readonly cameraSignalsBanner: Locator;
  readonly streamPlaceholder: Locator;
  readonly detectionFootnote: Locator;
  readonly noCameraPlaceholder: Locator;

  constructor(private readonly page: Page) {
    this.notificationPanel = page.locator('section[aria-labelledby="notification-list-title"]');
    this.typeFilterTrigger = page.getByRole('combobox', { name: 'Loại thông báo', exact: true });
    this.typeFilterListbox = page.getByRole('listbox', { name: 'Loại thông báo', exact: true });
    this.historyToggleButton = this.notificationPanel.getByRole('button', {
      name: /^(Lịch sử|Về hôm nay)$/,
    });
    this.notificationRows = this.notificationPanel.locator('ul li button');
    this.notificationLoading = this.notificationPanel.getByText('Đang tải thông báo…');
    this.notificationEmpty = this.notificationPanel.getByText(
      /Không có thông báo phù hợp|Hôm nay chưa có thông báo|Chưa có thông báo trước hôm nay/,
    );

    this.eventsSection = page.locator('section[aria-labelledby="events-title"]');
    this.eventCards = this.eventsSection.locator('article');
    this.eventsLoading = page.getByText('Đang đồng bộ sự kiện camera…');

    this.detailDialog = page.getByRole('dialog');
    this.detailHeading = this.detailDialog.getByRole('heading', { level: 2 });
    this.closeDetailButton = this.detailDialog.getByRole('button', { name: 'Đóng', exact: true });

    this.viewModeGroup = page.getByRole('group', { name: 'Chế độ xem camera' });
    this.listModeButton = this.viewModeGroup.getByRole('button', {
      name: 'Dạng danh sách',
      exact: true,
    });
    this.gridModeButton = this.viewModeGroup.getByRole('button', {
      name: /^(Lưới toàn bộ cam|Dạng lưới)$/,
    });
    this.cameraItems = page.locator('button').filter({ hasText: /CAM|Camera|RTSP|WEBCAM|VIDEO/ });
    this.debugToggleButton = page.getByRole('button', { name: /^Debug View: (BẬT|TẮT)$/ });
    this.personBoundaryButton = page.getByRole('button', {
      name: /Person boundary: (ON|OFF)/,
    });
    this.zoneBoundaryButton = page.getByRole('button', {
      name: /Zone boundary: (ON|OFF)/,
    });
    this.gridToolbar = page.getByRole('group', { name: 'Điều khiển lưới camera' });
    this.osdToggleButton = this.gridToolbar.getByRole('button', { name: /^OSD: (BẬT|TẮT)$/ });
    this.aiBoxToggleButton = this.gridToolbar.getByRole('button', {
      name: /^AI Box: (BẬT|TẮT)$/,
    });
    this.liveAnnotationSvg = page.locator('svg[aria-label="Nhận diện trực tiếp"]');
    this.personBoxes = this.liveAnnotationSvg.locator('g.person-box-layer');
    this.cameraSignalsBanner = page.locator('[aria-label="Cảnh báo camera"]');
    this.streamPlaceholder = page.getByText(
      /^(Đang chờ nguồn phát camera|Camera đang tắt|Không tải được dữ liệu camera)$/,
    );
    this.detectionFootnote = page.getByText(
      /(No current person detections|person detection\(s\) from Frigate)/,
    );
    this.noCameraPlaceholder = page.getByText('Vui lòng chọn một camera để xem trực tiếp.');
  }

  async gotoCaregiverEvents(sidebarNav: SidebarNav): Promise<void> {
    await sidebarNav.gotoDashboard();
    await sidebarNav.goTo('events', CAREGIVER_NAV_TITLES.events);
    await expect(this.notificationPanel).toBeVisible();
    await expect(this.notificationLoading).toHaveCount(0);
  }

  async gotoViewerEvents(sidebarNav: SidebarNav): Promise<void> {
    await sidebarNav.gotoDashboard();
    await sidebarNav.goTo('events', VIEWER_NAV_TITLES.events);
    await expect(this.eventsSection).toBeVisible();
    await expect(this.eventsLoading).toHaveCount(0);
  }

  async gotoCameras(sidebarNav: SidebarNav): Promise<void> {
    await sidebarNav.gotoDashboard();
    await sidebarNav.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
    await expect(this.viewModeGroup).toBeVisible();
  }

  async selectNotificationTypeFilter(optionLabel: string): Promise<void> {
    await this.typeFilterTrigger.click();
    await expect(this.typeFilterListbox).toBeVisible();
    const responsePromise = this.page
      .waitForResponse(
        (response) => response.url().includes('/events?') && response.request().method() === 'GET',
        { timeout: 15_000 },
      )
      .catch(() => null);
    await this.typeFilterListbox.getByRole('option', { name: optionLabel, exact: true }).click();
    await responsePromise;
    await expect(this.notificationLoading).toHaveCount(0);
  }

  eventCardByTitle(title: string | RegExp): Locator {
    return this.eventCards.filter({
      has: this.page.getByRole('heading', {
        level: 3,
        name: title,
        exact: typeof title === 'string',
      }),
    });
  }

  async openCardDetail(card: Locator): Promise<void> {
    await card.getByRole('button', { name: /^(Xem chi tiết|Xem lại|Xử lý khẩn cấp)$/ }).click();
    await expect(this.detailDialog).toBeVisible();
    await expect(this.detailHeading).toBeVisible();
  }

  detailValue(label: string): Locator {
    return this.detailDialog
      .locator('span')
      .filter({ hasText: new RegExp(`^${label}$`) })
      .locator('xpath=following-sibling::span[1]');
  }

  async closeDetailModal(): Promise<void> {
    await this.closeDetailButton.click();
    await expect(this.detailDialog).toHaveCount(0);
  }

  async toggleAndRestore(button: Locator, onToken: string, offToken: string): Promise<void> {
    await expect(button).toBeVisible();
    const before = (await button.textContent()) ?? '';
    const startsOn = before.includes(onToken);
    const flipped = startsOn ? offToken : onToken;
    const restored = startsOn ? onToken : offToken;

    await button.click();
    await expect(button).toContainText(flipped);
    await button.click();
    await expect(button).toContainText(restored);
  }

  async verifyListDebugControlsAndStream(): Promise<void> {
    if ((await this.noCameraPlaceholder.count()) > 0) return;

    await expect(this.debugToggleButton).toBeVisible();
    const initialDebugLabel = (await this.debugToggleButton.textContent()) ?? '';
    const initiallyEnabled = initialDebugLabel.includes('BẬT');

    if (!initiallyEnabled) {
      await this.debugToggleButton.click();
      await expect(this.debugToggleButton).toContainText('Debug View: BẬT');
    }

    await this.toggleAndRestore(this.personBoundaryButton, 'ON', 'OFF');
    await this.toggleAndRestore(this.zoneBoundaryButton, 'ON', 'OFF');

    if ((await this.liveAnnotationSvg.count()) > 0) {
      await expect(this.liveAnnotationSvg).toBeVisible();
      if ((await this.personBoxes.count()) > 0) {
        await expect(this.cameraSignalsBanner).toBeVisible();
      }
    } else {
      await expect(this.streamPlaceholder.or(this.detectionFootnote).first()).toBeVisible();
    }

    if (!initiallyEnabled) {
      await this.debugToggleButton.click();
      await expect(this.debugToggleButton).toContainText('Debug View: TẮT');
    }
  }
}
