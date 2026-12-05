import { expect, type Page } from '@playwright/test';
import type { components } from '@cam/contracts';
import { openManagement } from './known-faces.page';
type Schema = components['schemas'];
export type ViewerFormInput = Schema['CreateHouseholdMemberRequest'];
export type CameraGrantInput = Schema['HouseholdCameraGrant'] & { cameraName: string };
export type ContactFormInput = Schema['HouseholdContactRequest'];
export type WellnessFormInput = Schema['CreateWellnessScheduleRequest'];

export class HouseholdPage {
  constructor(readonly page: Page) {}
  get region() {
    return this.page.getByRole('region', { name: 'Thành viên gia đình', exact: true });
  }
  get viewerForm() {
    return this.page.getByRole('form', { name: 'Thêm thành viên gia đình' });
  }
  get contactForm() {
    return this.page.getByRole('form', { name: 'Liên hệ khẩn cấp' });
  }
  get wellnessForm() {
    return this.page.locator('form').filter({ has: this.page.getByLabel('Người được giám sát') });
  }
  async open() {
    await openManagement(this.page, 'Thành viên gia đình');
    await expect(this.region).toBeVisible();
  }
  async openWellness() {
    await openManagement(this.page, 'Kiểm tra an toàn');
    await expect(this.wellnessForm).toBeVisible();
  }
  async createViewer(input: ViewerFormInput) {
    await this.region.getByRole('button', { name: 'Thêm thành viên', exact: true }).click();
    await this.viewerForm.getByLabel('Họ tên').fill(input.fullName);
    await this.viewerForm.getByLabel('Email', { exact: true }).fill(input.email);
    if (input.password !== undefined)
      await this.viewerForm.getByLabel('Mật khẩu cấp cho thành viên').fill(input.password);
    if (input.cognitoSub !== undefined)
      await this.viewerForm.getByLabel('Mã người dùng Cognito').fill(input.cognitoSub);
    await this.viewerForm.getByRole('button', { name: /Tạo|Thêm thành viên/ }).click();
  }
  async setCameraGrants(memberName: string, grants: CameraGrantInput[]) {
    await this.region
      .getByRole('article')
      .filter({ has: this.page.getByRole('heading', { name: new RegExp(memberName) }) })
      .getByRole('button', { name: 'Quyền camera' })
      .click();
    const form = this.page.getByRole('form', { name: 'Quyền camera của ' + memberName });
    const rows = form.getByRole('row');
    for (let i = 1; i < (await rows.count()); i++) {
      const row = rows.nth(i);
      const text = await row.textContent();
      const grant = grants.find((g) => text?.includes(g.cameraName));
      await row
        .getByRole('checkbox')
        .nth(0)
        .setChecked(grant?.canLive ?? false);
      await row
        .getByRole('checkbox')
        .nth(1)
        .setChecked(grant?.canPlayback ?? false);
    }
    await form.getByRole('button', { name: 'Lưu quyền truy cập' }).click();
  }
  async openContact(contactName?: string) {
    if (!contactName) await this.region.getByRole('button', { name: 'Thêm liên hệ' }).click();
    else
      await this.region
        .locator('div')
        .filter({ has: this.page.locator('strong').filter({ hasText: contactName }) })
        .filter({ has: this.page.getByRole('button', { name: 'Sửa', exact: true }) })
        .last()
        .getByRole('button', { name: 'Sửa', exact: true })
        .click();
  }
  async saveContact(input: ContactFormInput) {
    await this.contactForm.getByLabel('Họ tên').fill(input.name);
    await this.contactForm.getByLabel('Điện thoại').fill(input.phone);
    await this.contactForm.getByLabel('Thứ tự liên hệ').selectOption(String(input.priority));
    await this.contactForm.getByLabel('Sử dụng liên hệ này').setChecked(input.isEnabled);
    await this.contactForm.getByRole('button', { name: 'Lưu liên hệ' }).click();
  }
  async saveSchedule(input: WellnessFormInput) {
    const form = this.wellnessForm;
    await form.getByLabel('Người được giám sát').selectOption(input.residentUserId);
    await form.getByLabel('Tên lịch').fill(input.name ?? 'E2E');
    await form.getByLabel('Giờ kiểm tra').fill(input.checkAt);
    await form.getByLabel('Múi giờ').fill(input.timezone ?? 'Asia/Ho_Chi_Minh');
    await form.getByLabel('Khoảng theo dõi (giờ)').fill(String(input.lookbackHours));
    await form.getByLabel('Thời gian phản hồi (giây)').fill(String(input.graceSeconds));
    for (let day = 1; day <= 7; day++)
      await form
        .getByLabel(day === 7 ? 'Chủ nhật' : 'Thứ ' + (day + 1), { exact: true })
        .setChecked(input.daysOfWeek.includes(day));
    await form.getByLabel('Bật lịch (cần liên kết Telegram)').setChecked(input.isEnabled ?? false);
    await form.getByRole('button', { name: 'Lưu lịch' }).click();
  }
}
