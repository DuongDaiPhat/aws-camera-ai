import { expect, type Locator, type Page } from '@playwright/test';

interface ApiCameraItem {
  id: string;
  name: string;
}

interface ApiZoneItem {
  id: string;
  name: string;
}

const DEFAULT_BASE_URL = process.env.BASE_URL ?? 'https://argusai-staging.duckdns.org';

/**
 * Page Object Model for M4 Zones (`ZonesView`, `CameraZonePreview`,
 * `ZonePolygonEditor`, `ZoneForm`, `ZoneList`, `DeleteZoneDialog`).
 */
export class ZonesPage {
  readonly heading: Locator;
  readonly addZoneButton: Locator;
  readonly previewSvg: Locator;
  readonly zoneNameInput: Locator;
  readonly zoneTypeSelect: Locator;
  readonly saveZoneButton: Locator;
  readonly editZoneButton: Locator;
  readonly cancelEditorButton: Locator;
  readonly deleteZoneTrigger: Locator;
  readonly deleteDialog: Locator;
  readonly undoVertexButton: Locator;
  readonly removeLastVertexButton: Locator;
  readonly finishPolygonButton: Locator;

  constructor(private readonly page: Page) {
    this.heading = page.getByRole('heading', { name: /Khu vực giám sát/ });
    this.addZoneButton = page.getByRole('button', { name: /Thêm vùng/ });
    this.previewSvg = page.locator('svg[aria-label="Các vùng được cấu hình trên camera"]');
    this.zoneNameInput = page.getByLabel('Tên vùng');
    this.zoneTypeSelect = page.getByLabel('Loại vùng');
    this.saveZoneButton = page.getByRole('button', { name: 'Lưu vùng' });
    this.editZoneButton = page.getByRole('button', { name: 'Sửa', exact: true });
    this.cancelEditorButton = page.getByRole('button', { name: 'Hủy', exact: true });
    this.deleteZoneTrigger = page.getByRole('button', { name: 'Xóa vùng', exact: true }).first();
    this.deleteDialog = page.getByRole('dialog');
    this.undoVertexButton = page.getByRole('button', { name: 'Hoàn tác điểm' });
    this.removeLastVertexButton = page.getByRole('button', { name: 'Xóa đỉnh cuối' });
    this.finishPolygonButton = page.getByRole('button', { name: 'Hoàn tất polygon' });
  }

  /**
   * Ensures a camera with a loaded preview snapshot is selected and `+ Thêm vùng` is enabled.
   */
  async waitForReadyWithSnapshot(preferredCameraName?: string): Promise<void> {
    await expect(this.heading).toBeVisible({ timeout: 20_000 });
    if (preferredCameraName) {
      const cameraSelector = this.page.getByRole('combobox').first();
      if (await cameraSelector.isVisible()) {
        const options = await cameraSelector.locator('option').allTextContents();
        const match = options.find((opt) => opt.includes(preferredCameraName));
        if (match) {
          await cameraSelector.selectOption({ label: match });
        }
      }
    }
    await expect(this.previewSvg).toBeVisible({ timeout: 20_000 });
    await expect(this.addZoneButton).toBeEnabled({ timeout: 20_000 });
  }

  /** Enters zone creation mode by clicking `+ Thêm vùng`. */
  async startAddZone(): Promise<void> {
    await expect(this.addZoneButton).toBeEnabled({ timeout: 15_000 });
    await this.addZoneButton.click();
    await expect(this.zoneNameInput).toBeVisible();
  }

  /**
   * Clicks normalized `(xRatio, yRatio)` points inside the preview SVG bounding box
   * to add polygon vertices while drawing.
   */
  async drawPolygonPoints(points: Array<[number, number]>): Promise<void> {
    await expect(this.previewSvg).toBeVisible();
    const box = await this.previewSvg.boundingBox();
    expect(box).not.toBeNull();
    if (!box) return;

    for (const [rx, ry] of points) {
      await this.page.mouse.click(box.x + box.width * rx, box.y + box.height * ry);
    }
  }

  /** Returns the zone list button in `ZoneList` by zone name (avoids matching SVG text labels). */
  zoneItem(zoneName: string): Locator {
    return this.page.getByRole('button').filter({ hasText: zoneName }).first();
  }

  /** Saves the current zone form and waits for the zone API response. */
  async saveZone(method: 'POST' | 'PATCH'): Promise<void> {
    await expect(this.saveZoneButton).toBeEnabled({ timeout: 10_000 });
    const responsePromise = this.page.waitForResponse(
      (res) => res.url().includes('/zones') && res.request().method() === method,
    );
    await this.saveZoneButton.click();
    const response = await responsePromise;
    expect(response.ok()).toBeTruthy();
  }

  /** Opens `DeleteZoneDialog` for the currently selected zone and clicks `Giữ lại` or `Xóa vùng`. */
  async triggerDeleteDialog(confirmDelete: boolean): Promise<void> {
    if (!(await this.deleteZoneTrigger.isVisible())) {
      await expect(this.editZoneButton).toBeVisible({ timeout: 10_000 });
      await this.editZoneButton.click();
    }
    await expect(this.deleteZoneTrigger).toBeVisible({ timeout: 10_000 });
    await this.deleteZoneTrigger.click();
    await expect(this.deleteDialog).toBeVisible();

    if (confirmDelete) {
      const responsePromise = this.page.waitForResponse(
        (res) => res.url().includes('/zones/') && res.request().method() === 'DELETE',
      );
      await this.deleteDialog.getByRole('button', { name: 'Xóa vùng', exact: true }).click();
      const response = await responsePromise;
      expect(response.ok()).toBeTruthy();
      await expect(this.deleteDialog).toBeHidden({ timeout: 10_000 });
    } else {
      await this.deleteDialog.getByRole('button', { name: 'Giữ lại', exact: true }).click();
      await expect(this.deleteDialog).toBeHidden({ timeout: 10_000 });
    }
  }

  /** Cancels any active zone draft cleanly if open. */
  async cancelDraftIfOpen(): Promise<void> {
    if (await this.cancelEditorButton.isVisible()) {
      await this.cancelEditorButton.click();
    }
  }

  private async readAccessToken(): Promise<string> {
    return this.page.evaluate(() => window.sessionStorage.getItem('camerai_access_token') ?? '');
  }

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
   * Removes any zone matching exact `zoneName` across all visible household cameras.
   */
  async cleanupZoneByName(zoneName: string): Promise<void> {
    const token = await this.readAccessToken();
    if (!token) return;

    const base = this.apiBaseUrl();
    const headers = { Authorization: `Bearer ${token}` };
    const camRes = await this.page.request.get(`${base}/cameras`, { headers });
    if (!camRes.ok()) return;

    const camBody = (await camRes.json()) as { data?: ApiCameraItem[] };
    for (const cam of camBody.data ?? []) {
      const zRes = await this.page.request.get(
        `${base}/cameras/${encodeURIComponent(cam.id)}/zones`,
        { headers },
      );
      if (!zRes.ok()) continue;
      const zBody = (await zRes.json()) as { data?: ApiZoneItem[] };
      for (const zone of zBody.data ?? []) {
        if (zone.name === zoneName) {
          await this.page.request.delete(`${base}/zones/${encodeURIComponent(zone.id)}`, {
            headers,
          });
        }
      }
    }
  }

  /**
   * Removes any leftover zones matching `namePrefix` across all visible household cameras.
   */
  async cleanupZonesByPrefix(namePrefix = '[QA-NHAN]'): Promise<void> {
    const token = await this.readAccessToken();
    if (!token) return;

    const base = this.apiBaseUrl();
    const headers = { Authorization: `Bearer ${token}` };
    const camRes = await this.page.request.get(`${base}/cameras`, { headers });
    if (!camRes.ok()) return;

    const camBody = (await camRes.json()) as { data?: ApiCameraItem[] };
    for (const cam of camBody.data ?? []) {
      const zRes = await this.page.request.get(
        `${base}/cameras/${encodeURIComponent(cam.id)}/zones`,
        { headers },
      );
      if (!zRes.ok()) continue;
      const zBody = (await zRes.json()) as { data?: ApiZoneItem[] };
      for (const zone of zBody.data ?? []) {
        if (zone.name.startsWith(namePrefix)) {
          await this.page.request.delete(`${base}/zones/${encodeURIComponent(zone.id)}`, {
            headers,
          });
        }
      }
    }
  }
}
