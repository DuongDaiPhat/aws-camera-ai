import { expect, type Page } from '@playwright/test';
import type { components } from '@cam/contracts';
import { openManagement } from './known-faces.page';
export type ZoneFormInput = Pick<components['schemas']['CreateZoneRequest'], 'name'> &
  Partial<components['schemas']['CreateZoneRequest']> & { isEnabled?: boolean };

export class ZonesPage {
  constructor(readonly page: Page) {}
  get region() {
    return this.page.getByRole('region', { name: 'Cấu hình khu vực' });
  }
  get form() {
    return this.region.locator('form');
  }
  get canvas() {
    return this.region.locator('svg[aria-label="Các vùng được cấu hình trên camera"]');
  }
  async open() {
    await openManagement(this.page, 'Khu vực giám sát');
    await expect(this.region).toBeVisible();
  }
  async selectCamera(cameraName: string) {
    await this.region.getByRole('button').filter({ hasText: cameraName }).click();
  }
  async startCreate() {
    await this.region.getByRole('button', { name: '+ Thêm vùng', exact: true }).click();
  }
  async drawPolygon(points: readonly [number, number][]) {
    const box = await this.canvas.boundingBox();
    if (!box) throw new Error('Polygon preview is not visible');
    for (const [x, y] of points)
      await this.canvas.click({ position: { x: box.width * x, y: box.height * y } });
  }
  async fillZone(input: ZoneFormInput) {
    await this.form.getByLabel('Tên vùng', { exact: true }).fill(input.name);
    if (input.slug !== undefined) await this.form.getByLabel('Slug kỹ thuật').fill(input.slug);
    if (input.zoneType) await this.form.getByLabel('Loại vùng').selectOption(input.zoneType);
    if (input.minDwellSeconds !== undefined)
      await this.form
        .getByLabel('Thời gian lưu lại tối thiểu (giây)')
        .fill(String(input.minDwellSeconds));
    if (input.activeFrom !== undefined) {
      await this.form.getByLabel('Hoạt động cả ngày').setChecked(input.activeFrom === null);
      if (input.activeFrom !== null) {
        await this.form.getByLabel('Từ', { exact: true }).fill(input.activeFrom);
        await this.form.getByLabel('Đến', { exact: true }).fill(input.activeTo!);
      }
    }
    if (input.isEnabled !== undefined)
      await this.form.getByLabel('Cho phép vùng tạo cảnh báo').setChecked(input.isEnabled);
  }
  async save() {
    await this.form.getByRole('button', { name: 'Lưu vùng', exact: true }).click();
  }
  async openEdit(zoneName: string) {
    await this.region.getByRole('button', { name: new RegExp(zoneName) }).click();
    await this.region.getByRole('button', { name: 'Sửa', exact: true }).click();
  }
  async requestDelete(zoneName: string) {
    await this.openEdit(zoneName);
    await this.form.getByRole('button', { name: 'Xóa vùng' }).click();
  }
  async confirmDelete() {
    await this.page.getByRole('dialog').getByRole('button', { name: 'Xóa vùng' }).click();
  }
}
