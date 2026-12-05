import { expect, type Page } from '@playwright/test';

export async function openManagement(page: Page, name: string) {
  if (page.url() === 'about:blank' || new URL(page.url()).pathname !== '/') await page.goto('/');
  const mobileMenu = page.getByRole('button', { name: 'Mở menu', exact: true });
  if (await mobileMenu.isVisible()) await mobileMenu.click();
  await page.getByRole('button', { name, exact: true }).click();
}

export class KnownFacesPage {
  constructor(readonly page: Page) {}
  get region() {
    return this.page.getByRole('region', { name: 'Danh sách người quen' });
  }
  get createForm() {
    return this.page.getByRole('form', { name: 'Đăng ký người quen' });
  }
  async open() {
    await openManagement(this.page, 'Người quen');
    await expect(this.region.getByRole('heading', { name: 'Danh sách người quen' })).toBeVisible();
  }
  async openCreate() {
    await this.region.getByRole('button', { name: 'Thêm mới' }).click();
  }
  async fillIdentity(name: string, relationship?: string, viewerId?: string) {
    const form = this.page.getByRole('dialog').filter({ visible: true });
    await form.getByLabel('Tên', { exact: true }).fill(name);
    if (relationship !== undefined)
      await form.getByLabel('Quan hệ', { exact: true }).fill(relationship);
    if (viewerId !== undefined)
      await form.getByLabel('Liên kết tài khoản Viewer').selectOption(viewerId);
  }
  async uploadImages(paths: string[]) {
    await this.createForm.locator('input[type=file]').setInputFiles(paths);
  }
  async chooseFace(fileName: string, faceIndex: number) {
    await this.createForm
      .getByRole('button', { name: 'Chọn khuôn mặt ' + (faceIndex + 1) + ' trong ' + fileName })
      .click();
  }
  async submitCreate() {
    await this.createForm.getByRole('button', { name: /^Đăng ký/ }).click();
  }
  async openEdit(personName: string) {
    await this.region
      .getByRole('button', { name: 'Sửa / Liên kết Viewer cho ' + personName, exact: true })
      .click();
  }
  async saveEdit() {
    await this.page.getByRole('button', { name: 'Lưu thông tin', exact: true }).click();
  }
  async requestDelete(personName: string) {
    await this.region.getByRole('button', { name: 'Xóa ' + personName, exact: true }).click();
  }
  async confirmDelete() {
    await this.page.getByRole('dialog').getByRole('button', { name: 'Xóa vĩnh viễn' }).click();
  }
}
