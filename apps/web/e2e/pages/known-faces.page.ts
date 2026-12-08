import { expect, type Locator, type Page, type Response } from '@playwright/test';
import { CAREGIVER_NAV_TITLES, type SidebarNav } from './sidebar-nav.page';

export interface CreateKnownFaceInput {
  personName: string;
  relationship?: string;
  files: string | string[];
  linkedUserId?: string;
}

export interface EditKnownFaceInput {
  personName?: string;
  relationship?: string;
  linkedUserId?: string;
}

interface KnownFaceApiItem {
  id: string;
  personName: string;
}

export class KnownFacesPage {
  readonly section: Locator;
  readonly heading: Locator;
  readonly refreshButton: Locator;
  readonly addButton: Locator;
  readonly noticeBanner: Locator;
  readonly errorBanner: Locator;
  readonly loadingStatus: Locator;
  readonly emptyMessage: Locator;
  readonly totalCountBadge: Locator;
  readonly paginationNav: Locator;
  readonly prevPageButton: Locator;
  readonly nextPageButton: Locator;
  readonly pageIndicator: Locator;

  readonly formDialog: Locator;
  readonly addForm: Locator;
  readonly nameInput: Locator;
  readonly relationshipInput: Locator;
  readonly viewerSelect: Locator;
  readonly fileInput: Locator;
  readonly formError: Locator;
  readonly formBusyStatus: Locator;
  readonly submitCreateButton: Locator;
  readonly cancelFormButton: Locator;
  readonly closeFormButton: Locator;

  readonly deleteDialog: Locator;
  readonly deleteTitle: Locator;
  readonly confirmDeleteButton: Locator;
  readonly cancelDeleteButton: Locator;
  readonly deleteError: Locator;

  private apiKnownFacesUrl: string | null = null;

  constructor(private readonly page: Page) {
    this.section = page.locator('section[aria-labelledby="known-faces-title"]');
    this.heading = page.getByRole('heading', { level: 2, name: 'Danh sách người quen' });
    this.refreshButton = this.section.getByRole('button', { name: 'Tải lại', exact: true });
    this.addButton = this.section.getByRole('button', { name: 'Thêm mới', exact: true });
    this.noticeBanner = this.section.locator('> p[role="status"]');
    this.errorBanner = this.section.locator('> p[role="alert"]');
    this.loadingStatus = this.section.getByText('Đang tải danh sách…');
    this.emptyMessage = this.section.getByText('Chưa có hồ sơ nào.');
    this.totalCountBadge = this.section.locator('footer span', { hasText: /hồ sơ$/ });
    this.paginationNav = this.section.getByRole('navigation', { name: 'Phân trang người quen' });
    this.prevPageButton = this.section.getByRole('button', { name: 'Trang trước', exact: true });
    this.nextPageButton = this.section.getByRole('button', { name: 'Trang sau', exact: true });
    this.pageIndicator = this.paginationNav.locator('span[aria-live="polite"]');

    this.formDialog = page.locator('dialog[aria-labelledby="known-face-form-title"]');
    this.addForm = page.getByRole('form', { name: 'Đăng ký người quen' });
    this.nameInput = this.addForm.getByLabel('Tên', { exact: true });
    this.relationshipInput = this.addForm.getByLabel('Quan hệ', { exact: true });
    this.viewerSelect = this.addForm.getByLabel('Liên kết tài khoản Viewer', { exact: true });
    this.fileInput = this.addForm.locator('input[type="file"]');
    this.formError = this.addForm.locator('> p[role="alert"]');
    this.formBusyStatus = this.addForm.getByRole('status');
    this.submitCreateButton = this.addForm.locator('button[type="submit"]');
    this.cancelFormButton = this.addForm.getByRole('button', { name: 'Hủy', exact: true });
    this.closeFormButton = this.formDialog.getByRole('button', { name: 'Đóng', exact: true });

    this.deleteDialog = page.locator('dialog[aria-labelledby="delete-face-title"]');
    this.deleteTitle = this.deleteDialog.locator('#delete-face-title');
    this.confirmDeleteButton = this.deleteDialog.getByRole('button', {
      name: 'Xóa vĩnh viễn',
      exact: true,
    });
    this.cancelDeleteButton = this.deleteDialog.getByRole('button', { name: 'Hủy', exact: true });
    this.deleteError = this.deleteDialog.locator('[role="alert"]');
  }

  async goto(sidebarNav: SidebarNav): Promise<void> {
    const listResponsePromise = this.page
      .waitForResponse(
        (response) =>
          response.url().includes('/known-faces') && response.request().method() === 'GET',
        { timeout: 20_000 },
      )
      .catch(() => null);

    await sidebarNav.gotoDashboard();
    await sidebarNav.goTo('known-faces', CAREGIVER_NAV_TITLES['known-faces']);
    await expect(this.heading).toBeVisible();

    const listResponse = await listResponsePromise;
    if (listResponse) {
      this.apiKnownFacesUrl = listResponse.url().split('?')[0] ?? null;
    }
    await expect(this.loadingStatus).toHaveCount(0);
  }

  async reloadAndNavigate(sidebarNav: SidebarNav): Promise<void> {
    const listResponsePromise = this.page
      .waitForResponse(
        (response) =>
          response.url().includes('/known-faces') && response.request().method() === 'GET',
        { timeout: 20_000 },
      )
      .catch(() => null);

    await this.page.reload({ waitUntil: 'domcontentloaded' });
    await sidebarNav.waitForReady();
    await sidebarNav.goTo('known-faces', CAREGIVER_NAV_TITLES['known-faces']);
    await expect(this.heading).toBeVisible();

    const listResponse = await listResponsePromise;
    if (listResponse) {
      this.apiKnownFacesUrl = listResponse.url().split('?')[0] ?? null;
    }
    await expect(this.loadingStatus).toHaveCount(0);
  }

  card(personName: string): Locator {
    return this.section.locator('li').filter({
      has: this.page.getByRole('heading', { level: 3, name: personName, exact: true }),
    });
  }

  editButton(personName: string): Locator {
    return this.section.getByRole('button', {
      name: `Sửa / Liên kết Viewer cho ${personName}`,
      exact: true,
    });
  }

  deleteButton(personName: string): Locator {
    return this.section.getByRole('button', {
      name: `Xóa ${personName}`,
      exact: true,
    });
  }

  uploadCounterLabel(count: number): Locator {
    return this.addForm.getByText(`Ảnh nhận diện (${count}/5)`);
  }

  previewCards(): Locator {
    return this.addForm.locator('article');
  }

  previewCard(fileName: string): Locator {
    return this.addForm.locator('article').filter({ hasText: fileName });
  }

  previewNoFaceAlert(fileName: string): Locator {
    return this.previewCard(fileName).getByText('Không tìm thấy khuôn mặt. Hãy thay ảnh.');
  }

  removePreviewButton(fileName: string): Locator {
    return this.previewCard(fileName).getByRole('button', { name: 'Bỏ ảnh', exact: true });
  }

  editForm(personName?: string): Locator {
    return personName
      ? this.page.getByRole('form', { name: `Sửa người quen ${personName}`, exact: true })
      : this.page.locator('form[aria-label^="Sửa người quen "]');
  }

  editNameInput(form: Locator): Locator {
    return form.locator('input[name="name"]');
  }

  editRelationshipInput(form: Locator): Locator {
    return form.locator('input[name="relationship"]');
  }

  editViewerSelect(form: Locator): Locator {
    return form.locator('select[name="linkedUserId"]');
  }

  saveEditButton(form: Locator): Locator {
    return form.getByRole('button', { name: 'Lưu thông tin', exact: true });
  }

  cancelEditButton(form: Locator): Locator {
    return form.getByRole('button', { name: 'Hủy', exact: true });
  }

  editError(form: Locator): Locator {
    return form.locator('> p[role="alert"]');
  }

  private async goToFirstPage(): Promise<void> {
    if ((await this.paginationNav.count()) === 0) return;
    while (await this.prevPageButton.isEnabled()) {
      await this.prevPageButton.click();
    }
  }

  async findCardAcrossPages(personName: string): Promise<Locator | null> {
    await expect(this.loadingStatus).toHaveCount(0);
    await this.goToFirstPage();

    const target = this.card(personName);
    if ((await target.count()) > 0) {
      return target.first();
    }

    if ((await this.paginationNav.count()) === 0) {
      return null;
    }

    while (await this.nextPageButton.isEnabled()) {
      await this.nextPageButton.click();
      if ((await target.count()) > 0) {
        return target.first();
      }
    }

    return null;
  }

  async expectCardVisible(personName: string): Promise<Locator> {
    const found = await this.findCardAcrossPages(personName);
    expect(found, `Expected known face card "${personName}" to be present`).not.toBeNull();
    await expect(found!).toBeVisible();
    return found!;
  }

  async expectCardAbsent(personName: string): Promise<void> {
    const found = await this.findCardAcrossPages(personName);
    expect(found, `Expected known face card "${personName}" to be absent`).toBeNull();
  }

  async openAddModal(): Promise<void> {
    await this.addButton.click();
    await expect(this.formDialog).toBeVisible();
    await expect(this.addForm).toBeVisible();
  }

  async fillAddForm(input: CreateKnownFaceInput): Promise<void> {
    await this.nameInput.fill(input.personName);
    if (input.relationship !== undefined) {
      await this.relationshipInput.fill(input.relationship);
    }
    if (input.linkedUserId !== undefined) {
      await this.viewerSelect.selectOption(input.linkedUserId);
    }
    const files = Array.isArray(input.files) ? input.files : [input.files];
    if (files.length > 0) {
      await this.fileInput.setInputFiles(files);
    }
  }

  async submitAddFormExpectingResponse(): Promise<Response> {
    const responsePromise = this.page.waitForResponse(
      (response) =>
        response.url().includes('/known-faces') && response.request().method() === 'POST',
      { timeout: 30_000 },
    );
    await this.submitCreateButton.click();
    const response = await responsePromise;
    this.apiKnownFacesUrl = response.url().split('?')[0] ?? this.apiKnownFacesUrl;
    return response;
  }

  async createFace(input: CreateKnownFaceInput): Promise<Response> {
    await this.openAddModal();
    await this.fillAddForm(input);
    return this.submitAddFormExpectingResponse();
  }

  async openEditModal(personName: string): Promise<Locator> {
    await this.expectCardVisible(personName);
    await this.editButton(personName).click();
    const form = this.editForm(personName);
    await expect(form).toBeVisible();
    return form;
  }

  async editFace(currentName: string, input: EditKnownFaceInput): Promise<Response> {
    const form = await this.openEditModal(currentName);
    if (input.personName !== undefined) {
      await this.editNameInput(form).fill(input.personName);
    }
    if (input.relationship !== undefined) {
      await this.editRelationshipInput(form).fill(input.relationship);
    }
    if (input.linkedUserId !== undefined) {
      await this.editViewerSelect(form).selectOption(input.linkedUserId);
    }

    const responsePromise = this.page.waitForResponse(
      (response) =>
        response.url().includes('/known-faces/') && response.request().method() === 'PATCH',
      { timeout: 20_000 },
    );
    await this.saveEditButton(form).click();
    return responsePromise;
  }

  async openDeleteDialog(personName: string): Promise<void> {
    await this.expectCardVisible(personName);
    await this.deleteButton(personName).click();
    await expect(this.deleteDialog).toBeVisible();
    await expect(this.deleteTitle).toContainText(personName);
  }

  async confirmDelete(personName: string): Promise<Response> {
    await this.openDeleteDialog(personName);
    const responsePromise = this.page.waitForResponse(
      (response) =>
        response.url().includes('/known-faces/') && response.request().method() === 'DELETE',
      { timeout: 20_000 },
    );
    await this.confirmDeleteButton.click();
    return responsePromise;
  }

  async refreshList(): Promise<void> {
    const responsePromise = this.page.waitForResponse(
      (response) =>
        response.url().includes('/known-faces') && response.request().method() === 'GET',
      { timeout: 20_000 },
    );
    await this.refreshButton.click();
    const response = await responsePromise;
    this.apiKnownFacesUrl = response.url().split('?')[0] ?? this.apiKnownFacesUrl;
    await expect(this.loadingStatus).toHaveCount(0);
  }

  async cleanupByNames(names: readonly string[]): Promise<void> {
    const targets = names.filter(Boolean);
    if (targets.length === 0) return;

    const apiUrl =
      this.apiKnownFacesUrl ?? new URL('/api/v1/known-faces', this.page.url()).toString();
    await this.page
      .evaluate(
        async ({ endpoint, targetNames }: { endpoint: string; targetNames: readonly string[] }) => {
          const token = window.sessionStorage.getItem('camerai_access_token');
          if (!token) return;
          const res = await fetch(endpoint, {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!res.ok) return;
          const payload = (await res.json()) as { data?: KnownFaceApiItem[] };
          const items = Array.isArray(payload.data) ? payload.data : [];
          for (const item of items) {
            if (targetNames.includes(item.personName)) {
              await fetch(`${endpoint}/${item.id}`, {
                method: 'DELETE',
                headers: { Authorization: `Bearer ${token}` },
              });
            }
          }
        },
        { endpoint: apiUrl, targetNames: targets },
      )
      .catch(() => undefined);
  }
}
