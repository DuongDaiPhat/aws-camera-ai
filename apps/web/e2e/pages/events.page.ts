import { expect, type Locator, type Page } from '@playwright/test';

export type EventFilterTab = 'ALL' | 'URGENT' | 'SAFE' | 'INFO';
export type EventPageSize = 5 | 10 | 20;

const FILTER_TAB_LABELS: Record<EventFilterTab, string> = {
  ALL: 'Tất cả',
  URGENT: 'Cần xử lý',
  SAFE: 'Đã an toàn',
  INFO: 'Thông tin',
};

/**
 * Page Object Model for Cluster 4 Event & Notification screens:
 * - Caregiver `NotificationInbox` (`activeNav === 'events'`, h1 `Thông báo`)
 * - Viewer `EventHistory` (`activeNav === 'events'`, h1 `Thông báo của tôi`)
 * - Header SOS button (`VIEWER`), `NotificationBell`, live SSE notice, and `FireAttention` dialog.
 */
export class EventsPage {
  constructor(private readonly page: Page) {}

  get heading(): Locator {
    return this.page.getByRole('heading', { level: 1 });
  }

  // --- TopHeader SOS (VIEWER only) & NotificationBell (CAREGIVER / VIEWER) ---

  get headerSosButton(): Locator {
    return this.page.locator('header button').filter({ hasText: /Yêu cầu trợ giúp|Đang gửi…/ });
  }

  get sosSuccessBanner(): Locator {
    return this.page
      .getByRole('status')
      .filter({ hasText: 'Đã gửi yêu cầu trợ giúp khẩn cấp tới người chăm sóc trong hộ.' });
  }

  get sosErrorBanner(): Locator {
    return this.page.getByRole('alert').filter({ hasText: /Không thể gửi yêu cầu trợ giúp/ });
  }

  get liveSseNotice(): Locator {
    return this.page.getByRole('status').filter({ hasText: 'Vừa chèn lên đầu danh sách' });
  }

  get bellButton(): Locator {
    return this.page.getByRole('button', { name: 'Thông báo mới nhất' });
  }

  get bellDialog(): Locator {
    return this.page.getByRole('dialog', { name: 'Thông báo mới nhất' });
  }

  get bellCloseButton(): Locator {
    return this.bellDialog.getByRole('button', { name: 'Đóng thông báo' });
  }

  get bellViewAllButton(): Locator {
    return this.bellDialog.getByRole('button', { name: 'Xem tất cả' });
  }

  get bellItems(): Locator {
    return this.bellDialog.locator('ul > li > button');
  }

  // --- Caregiver NotificationInbox (`activeNav === 'events'` for CAREGIVER) ---

  get inboxSection(): Locator {
    return this.page.locator('section[aria-labelledby="notification-list-title"]');
  }

  get inboxListTitle(): Locator {
    return this.page.locator('#notification-list-title');
  }

  get inboxResultCount(): Locator {
    return this.inboxSection.locator('[aria-live="polite"]');
  }

  get inboxMetrics(): Locator {
    return this.page.locator('dl[aria-label="Thống kê thông báo hôm nay"]');
  }

  get inboxTypeFilterButton(): Locator {
    return this.inboxSection.locator('button[role="combobox"][aria-label="Loại thông báo"]');
  }

  get inboxStateFilterButton(): Locator {
    return this.inboxSection.locator('button[role="combobox"][aria-label="Trạng thái xử lý"]');
  }

  get inboxPeriodFilterButton(): Locator {
    return this.inboxSection.locator('button[aria-haspopup="dialog"][aria-label^="Khoảng "]');
  }

  get inboxHistoryToggleButton(): Locator {
    return this.inboxSection.getByRole('button', { name: /^(Lịch sử|Về hôm nay)$/ });
  }

  get inboxResultsRegion(): Locator {
    return this.inboxSection.locator('[aria-busy]');
  }

  get inboxRows(): Locator {
    return this.inboxSection.locator('ul > li > button');
  }

  get inboxErrorAlert(): Locator {
    return this.inboxSection.getByRole('alert');
  }

  get inboxRetryButton(): Locator {
    return this.inboxErrorAlert.getByRole('button', { name: 'Thử lại' });
  }

  get inboxPaginationNav(): Locator {
    return this.inboxSection.getByRole('navigation', { name: 'Trang thông báo' });
  }

  // --- Viewer EventHistory (`activeNav === 'events'` for VIEWER) ---

  get eventsSection(): Locator {
    return this.page.locator('section[aria-labelledby="events-title"]');
  }

  get eventsListHeading(): Locator {
    return this.page.locator('#events-title');
  }

  get filterTablist(): Locator {
    return this.page.getByRole('tablist', { name: 'Bộ lọc sự kiện' });
  }

  get eventCards(): Locator {
    return this.eventsSection.locator('article');
  }

  get paginationNav(): Locator {
    return this.page.getByRole('navigation', { name: 'Phân trang sự kiện' });
  }

  get paginationInfo(): Locator {
    return this.paginationNav.getByText(/Hiển thị \d+ - \d+ trong \d+ sự kiện/);
  }

  get prevPageButton(): Locator {
    return this.paginationNav.getByRole('button', { name: 'Trang trước' });
  }

  get nextPageButton(): Locator {
    return this.paginationNav.getByRole('button', { name: 'Trang sau' });
  }

  get emptyState(): Locator {
    return this.eventsSection.getByRole('status');
  }

  get emptyStateHeading(): Locator {
    return this.emptyState.getByRole('heading', { name: 'Hiện chưa có sự kiện cảnh báo nào' });
  }

  get resetFilterButton(): Locator {
    return this.page.locator('#empty-state-reset-filter-btn');
  }

  get errorState(): Locator {
    return this.eventsSection.getByRole('alert');
  }

  get errorStateHeading(): Locator {
    return this.errorState.getByRole('heading', {
      name: 'Không kết nối được với hệ thống giám sát',
    });
  }

  get errorRetryButton(): Locator {
    return this.errorState.getByRole('button', { name: 'Thử lại' });
  }

  // --- FireAttention overlay ---

  get fireAttentionDialog(): Locator {
    return this.page.locator('[role="alertdialog"][aria-labelledby="fire-attention-title"]');
  }

  get fireAttentionTitle(): Locator {
    return this.fireAttentionDialog.locator('#fire-attention-title');
  }

  get fireAttentionDescription(): Locator {
    return this.fireAttentionDialog.locator('#fire-attention-description');
  }

  get fireEmergencyCallLink(): Locator {
    return this.fireAttentionDialog.locator('a[href="tel:114"]');
  }

  get fireInspectButton(): Locator {
    return this.fireAttentionDialog.getByRole('button', { name: /Kiểm tra & xử lý ngay/ });
  }

  // --- Caregiver NotificationInbox methods ---

  async waitForInboxReady(): Promise<void> {
    await expect(this.heading).toHaveText('Thông báo');
    await expect(this.inboxSection).toBeVisible();
    await expect(this.inboxResultsRegion).toHaveAttribute('aria-busy', 'false');
  }

  async selectInboxTypeFilter(optionLabel: string): Promise<void> {
    await this.inboxTypeFilterButton.click();
    const listbox = this.page.getByRole('listbox', { name: 'Loại thông báo' });
    await expect(listbox).toBeVisible();
    await listbox.getByRole('option', { name: optionLabel, exact: true }).click();
    await expect(this.inboxResultsRegion).toHaveAttribute('aria-busy', 'false');
  }

  async selectInboxStateFilter(optionLabel: string): Promise<void> {
    await this.inboxStateFilterButton.click();
    const listbox = this.page.getByRole('listbox', { name: 'Trạng thái xử lý' });
    await expect(listbox).toBeVisible();
    await listbox.getByRole('option', { name: optionLabel, exact: true }).click();
    await expect(this.inboxResultsRegion).toHaveAttribute('aria-busy', 'false');
  }

  async switchInboxToHistory(): Promise<void> {
    const label = (await this.inboxHistoryToggleButton.textContent())?.trim();
    if (label === 'Lịch sử') {
      await this.inboxHistoryToggleButton.click();
    }
    await expect(this.inboxListTitle).toHaveText('Lịch sử thông báo');
    await expect(this.inboxResultsRegion).toHaveAttribute('aria-busy', 'false');
  }

  async switchInboxToToday(): Promise<void> {
    const label = (await this.inboxHistoryToggleButton.textContent())?.trim();
    if (label === 'Về hôm nay') {
      await this.inboxHistoryToggleButton.click();
    }
    await expect(this.inboxListTitle).toHaveText('Thông báo trong ngày');
    await expect(this.inboxResultsRegion).toHaveAttribute('aria-busy', 'false');
  }

  inboxPageButton(pageNumber: number): Locator {
    return this.inboxPaginationNav.getByRole('button', {
      name: `Trang ${pageNumber}`,
      exact: true,
    });
  }

  async openInboxRow(index = 0): Promise<void> {
    const row = this.inboxRows.nth(index);
    await expect(row).toBeVisible();
    await row.click();
  }

  // --- Viewer EventHistory methods ---

  async waitForEventHistoryReady(): Promise<void> {
    await expect(this.eventsListHeading).toHaveText('Danh sách thông báo');
    await expect(this.filterTablist).toBeVisible();
  }

  filterTab(tab: EventFilterTab): Locator {
    return this.filterTablist.locator(`[role="tab"][data-value="${tab}"]`);
  }

  async selectFilterTab(tab: EventFilterTab): Promise<void> {
    const button = this.filterTab(tab);
    await expect(button).toBeVisible();
    await button.click();
    await expect(button).toHaveAttribute('aria-selected', 'true');
  }

  async getFilterTabCount(tab: EventFilterTab): Promise<number> {
    const label = await this.filterTab(tab).getAttribute('aria-label');
    const match = /\((\d+)\)/.exec(label ?? '');
    if (!match) {
      throw new Error(`Could not parse count for filter tab ${tab} from aria-label "${label}"`);
    }
    return Number(match[1]);
  }

  pageSizeButton(size: EventPageSize): Locator {
    return this.paginationNav.getByRole('button', {
      name: `Hiển thị ${size} sự kiện mỗi trang`,
      exact: true,
    });
  }

  async selectPageSize(size: EventPageSize): Promise<void> {
    await this.pageSizeButton(size).click();
  }

  pageNumberButton(pageNumber: number): Locator {
    return this.paginationNav.getByRole('button', { name: String(pageNumber), exact: true });
  }

  async openEventCardDetail(index = 0): Promise<void> {
    const card = this.eventCards.nth(index);
    await expect(card).toBeVisible();
    await card.getByRole('button').click();
  }

  // --- Header SOS & NotificationBell methods ---

  async triggerHeaderSos(): Promise<void> {
    await expect(this.headerSosButton).toBeEnabled();
    await this.headerSosButton.click();
  }

  async openNotificationBell(): Promise<void> {
    await expect(this.bellButton).toBeVisible();
    await this.bellButton.click();
    await expect(this.bellDialog).toBeVisible();
  }

  // --- FireAttention methods ---

  async expectFireAttentionVisible(): Promise<void> {
    await expect(this.fireAttentionDialog).toBeVisible();
    await expect(this.fireAttentionTitle).toContainText('Phát hiện lửa');
    await expect(this.fireEmergencyCallLink).toBeVisible();
    await expect(this.fireEmergencyCallLink).toHaveText(/Gọi 114/);
  }

  async inspectFireAttention(): Promise<void> {
    await this.fireInspectButton.click();
  }

  static getFilterLabel(tab: EventFilterTab): string {
    return FILTER_TAB_LABELS[tab];
  }
}
