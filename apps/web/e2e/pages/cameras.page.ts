import { expect, type Locator, type Page } from '@playwright/test';

interface ApiCameraItem {
  id: string;
  name: string;
  isEnabled?: boolean;
  detectFps?: number;
}

const DEFAULT_BASE_URL = process.env.BASE_URL ?? 'https://argusai-staging.duckdns.org';

/**
 * Page Object Model for the Cameras tab (`CameraView`, `AddCameraButton`,
 * `CameraList`, `CameraGridView`, `CameraSourceForm`, `CameraSettingsPanel`).
 */
export class CamerasPage {
  readonly heading: Locator;
  readonly addCameraButton: Locator;
  readonly addCameraDialog: Locator;
  readonly searchInput: Locator;
  readonly listViewButton: Locator;
  readonly gridViewButton: Locator;
  readonly gridToolbar: Locator;
  readonly refreshButton: Locator;

  constructor(private readonly page: Page) {
    this.heading = page.getByRole('heading', { name: 'Quản lý Camera & Nguồn phát' });
    this.addCameraButton = page.getByRole('button', { name: /Thêm camera/ });
    this.addCameraDialog = page.getByRole('dialog', { name: 'Thêm camera trong hộ' });
    this.searchInput = page.getByLabel('Tìm camera');
    this.listViewButton = page.getByRole('button', { name: 'Dạng danh sách' }).first();
    this.gridViewButton = page.getByRole('button', { name: /Lưới toàn bộ cam|Dạng lưới/ }).first();
    this.gridToolbar = page.getByLabel('Điều khiển lưới camera');
    this.refreshButton = page.getByRole('button', { name: 'Làm mới' });
  }

  /** Verifies that the Cameras page heading and summary KPI banners are visible. */
  async expectLoaded(): Promise<void> {
    await expect(this.heading).toBeVisible({ timeout: 20_000 });
    for (const label of ['Tổng số camera', 'Đã bật', 'Đang trực tuyến', 'Lỗi kết nối']) {
      await expect(this.page.getByText(label, { exact: true }).first()).toBeVisible();
    }
  }

  /** Returns the camera card locator in `CameraList` matching exact camera name. */
  cameraCard(cameraName: string): Locator {
    return this.page
      .locator('[role="button"]')
      .filter({ has: this.page.getByRole('heading', { name: cameraName, exact: true }) })
      .first();
  }

  /** Selects a camera card from `CameraList` and waits for its detail panel. */
  async selectCamera(cameraName: string): Promise<void> {
    const card = this.cameraCard(cameraName);
    await expect(card).toBeVisible({ timeout: 15_000 });
    await card.click();
    await expect(
      this.page.getByRole('heading', { name: cameraName, exact: true }).last(),
    ).toBeVisible();
  }

  /** Opens the `Thêm camera trong hộ` dialog. */
  async openAddCameraDialog(): Promise<void> {
    await expect(this.addCameraButton).toBeVisible({ timeout: 15_000 });
    await this.addCameraButton.click();
    await expect(this.addCameraDialog).toBeVisible();
  }

  /** Creates a camera through `AddCameraButton` dialog and waits for POST `/household/cameras`. */
  async createCamera(cameraName: string): Promise<string> {
    await this.openAddCameraDialog();
    const nameInput = this.addCameraDialog.locator('input[name="name"]');
    await nameInput.fill(cameraName);

    const responsePromise = this.page.waitForResponse(
      (res) => res.url().includes('/household/cameras') && res.request().method() === 'POST',
    );
    await this.addCameraDialog.getByRole('button', { name: /Tạo camera/ }).click();
    const response = await responsePromise;
    const payload = (await response.json().catch(() => ({}))) as {
      id?: string;
      data?: { id?: string };
    };
    expect(response.ok(), `POST /household/cameras failed with ${response.status()}`).toBeTruthy();

    await expect(this.addCameraDialog).toBeHidden({ timeout: 15_000 });
    await expect(this.cameraCard(cameraName)).toBeVisible({ timeout: 15_000 });
    return payload.id ?? payload.data?.id ?? '';
  }

  /** Opens one of the detail tabs inside `CameraView`. */
  async openDetailTab(tabLabel: string | RegExp): Promise<void> {
    const tabButton = this.page.getByRole('button', { name: tabLabel }).first();
    await expect(tabButton).toBeVisible({ timeout: 15_000 });
    await tabButton.click();
  }

  /** Switches between list and grid modes and interacts with grid layout controls. */
  async switchToGridAndToggleControls(): Promise<void> {
    await expect(this.gridViewButton).toBeVisible();
    await this.gridViewButton.click();
    await expect(this.gridToolbar).toBeVisible({ timeout: 10_000 });
  }

  /** Switches back to list view from grid mode. */
  async switchToList(): Promise<void> {
    await expect(this.listViewButton).toBeVisible();
    await this.listViewButton.click();
    await expect(this.searchInput).toBeVisible({ timeout: 10_000 });
  }

  /** Filters cameras using one of the filter chips (`Tất cả`, `Bật`, `Tắt`, `Lỗi`). */
  async applyFilter(filterLabel: 'Tất cả' | 'Bật' | 'Tắt' | 'Lỗi'): Promise<void> {
    await this.page.getByRole('button', { name: filterLabel, exact: true }).click();
  }

  /** Reads `camerai_access_token` from `window.sessionStorage` on the active page. */
  private async readAccessToken(): Promise<string> {
    return this.page.evaluate(() => window.sessionStorage.getItem('camerai_access_token') ?? '');
  }

  /** Resolves the API origin from the active page URL or default Staging base URL. */
  private apiBaseUrl(): string {
    try {
      const url = new URL(this.page.url());
      if (url.protocol.startsWith('http')) {
        return `${url.origin}/api/v1`;
      }
    } catch {
      // Fallback when page is at about:blank
    }
    return `${DEFAULT_BASE_URL}/api/v1`;
  }

  /**
   * Deletes a specific camera by exact name (safe under parallel execution).
   */
  async cleanupCameraByName(cameraName: string): Promise<void> {
    const token = await this.readAccessToken();
    if (!token) return;

    const base = this.apiBaseUrl();
    const headers = { Authorization: `Bearer ${token}` };
    const listRes = await this.page.request.get(`${base}/cameras`, { headers });
    if (!listRes.ok()) return;

    const body = (await listRes.json()) as { data?: ApiCameraItem[] };
    const targets = (body.data ?? []).filter((cam) => cam.name === cameraName);
    for (const cam of targets) {
      await this.page.request.delete(`${base}/cameras/${encodeURIComponent(cam.id)}`, { headers });
    }
  }

  /**
   * Deletes all cameras whose name starts with `namePrefix` (sweep helper).
   */
  async cleanupCamerasByPrefix(namePrefix = '[QA-NHAN]'): Promise<void> {
    const token = await this.readAccessToken();
    if (!token) return;

    const base = this.apiBaseUrl();
    const headers = { Authorization: `Bearer ${token}` };
    const listRes = await this.page.request.get(`${base}/cameras`, { headers });
    if (!listRes.ok()) return;

    const body = (await listRes.json()) as { data?: ApiCameraItem[] };
    const targets = (body.data ?? []).filter((cam) => cam.name.startsWith(namePrefix));
    for (const cam of targets) {
      await this.page.request.delete(`${base}/cameras/${encodeURIComponent(cam.id)}`, { headers });
    }
  }
}
