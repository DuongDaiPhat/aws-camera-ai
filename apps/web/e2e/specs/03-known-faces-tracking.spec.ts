import { existsSync } from 'node:fs';
import path from 'node:path';
import { authStatePath, createRoleContext, expect, qaName, test } from '../fixtures/auth.fixture';
import { KnownFacesPage } from '../pages/known-faces.page';
import { FaceTrackingPage } from '../pages/face-tracking.page';
import { SidebarNav } from '../pages/sidebar-nav.page';

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const C3_ASSETS_DIR = path.resolve(__dirname, '../fixtures/assets/c3-face');

const INVALID_TXT_PATH = path.join(C3_ASSETS_DIR, 'invalid-note.txt');
const CORRUPT_JPG_PATH = path.join(C3_ASSETS_DIR, 'corrupt-image.jpg');
const NO_FACE_PNG_PATH = path.join(C3_ASSETS_DIR, 'no-face-blank.png');
const BVA_SAMPLE_PATHS = [1, 2, 3, 4, 5].map((index) =>
  path.join(C3_ASSETS_DIR, `bva-sample-${index}.png`),
);

function resolveValidFaceImagePath(): string {
  const candidates = [
    process.env.E2E_KNOWN_FACE_IMAGE_PATH,
    path.join(REPO_ROOT, 'artifacts/newman/fixtures/face-valid.png'),
    path.join(
      REPO_ROOT,
      'docs/test/FACE_TEST6_2026-11-23/evidence/crops/TC02-no-glasses-final-1795410461.084077-hx9jgm-r1.png',
    ),
  ].filter((candidate): candidate is string => Boolean(candidate && candidate.trim()));

  const resolved = candidates.find((candidate) => existsSync(candidate));
  if (!resolved) {
    throw new Error(
      'Missing valid single-face image for live Known Faces E2E. Set E2E_KNOWN_FACE_IMAGE_PATH or ensure the tracked face crop exists.',
    );
  }
  return resolved;
}

test.describe('Cluster 3 — M1 Face 5 lớp & Known Faces / Tracking Badges', () => {
  test.describe('Known Faces CRUD, Validation & Negative Uploads (Household A)', () => {
    test.describe.configure({ mode: 'serial' });

    test('E2E-C3-001: Caregiver creates known face and persists across reload', async ({
      caregiverAPage,
    }) => {
      const sidebar = new SidebarNav(caregiverAPage);
      const knownFaces = new KnownFacesPage(caregiverAPage);
      const personName = qaName('[QA-PHAT]', 'Face');
      const validFacePath = resolveValidFaceImagePath();

      await knownFaces.goto(sidebar);

      try {
        const createRes = await knownFaces.createFace({
          personName,
          relationship: 'Người thân',
          files: validFacePath,
        });
        expect(createRes.status()).toBe(201);

        await expect(knownFaces.formDialog).toBeHidden();
        await expect(knownFaces.noticeBanner).toContainText(
          /Đã đăng ký, (sẵn sàng nhận diện|đang chờ đồng bộ nhận diện)\./,
        );

        const card = await knownFaces.expectCardVisible(personName);
        await expect(card).toContainText('Người thân');
        await expect(card).toContainText('1 ảnh');
        await expect(card.locator('[data-ready]')).toHaveText(
          /^(Sẵn sàng nhận diện|Đang chờ đồng bộ)$/,
        );

        await knownFaces.reloadAndNavigate(sidebar);
        const persistedCard = await knownFaces.expectCardVisible(personName);
        await expect(persistedCard).toContainText('Người thân');
      } finally {
        await knownFaces.cleanupByNames([personName]);
      }
    });

    test('E2E-C3-002: Caregiver edits known face metadata & Viewer link options via KnownFaceEditor', async ({
      caregiverAPage,
    }) => {
      const sidebar = new SidebarNav(caregiverAPage);
      const knownFaces = new KnownFacesPage(caregiverAPage);
      const originalName = qaName('[QA-PHAT]', 'Orig');
      const updatedName = qaName('[QA-PHAT]', 'Edit');
      const validFacePath = resolveValidFaceImagePath();

      await knownFaces.goto(sidebar);

      try {
        const createRes = await knownFaces.createFace({
          personName: originalName,
          relationship: 'Bạn bè',
          files: validFacePath,
        });
        expect(createRes.status()).toBe(201);

        const form = await knownFaces.openEditModal(originalName);
        const viewerOptions = knownFaces.editViewerSelect(form).locator('option');
        expect(await viewerOptions.count()).toBeGreaterThanOrEqual(1);
        await expect(viewerOptions.first()).toHaveText('Chưa liên kết');

        await knownFaces.editNameInput(form).fill(updatedName);
        await knownFaces.editRelationshipInput(form).fill('Con gái');

        const patchPromise = caregiverAPage.waitForResponse(
          (response) =>
            response.url().includes('/known-faces/') && response.request().method() === 'PATCH',
          { timeout: 20_000 },
        );
        await knownFaces.saveEditButton(form).click();
        const patchRes = await patchPromise;
        expect(patchRes.status()).toBe(200);

        await expect(knownFaces.formDialog).toBeHidden();
        await expect(knownFaces.noticeBanner).toContainText('Đã cập nhật thông tin.');

        const updatedCard = await knownFaces.expectCardVisible(updatedName);
        await expect(updatedCard).toContainText('Con gái');
        await knownFaces.expectCardAbsent(originalName);

        await knownFaces.reloadAndNavigate(sidebar);
        const persistedCard = await knownFaces.expectCardVisible(updatedName);
        await expect(persistedCard).toContainText('Con gái');
      } finally {
        await knownFaces.cleanupByNames([originalName, updatedName]);
      }
    });

    test('E2E-C3-003: Caregiver cancels delete guard then permanently deletes known face', async ({
      caregiverAPage,
    }) => {
      const sidebar = new SidebarNav(caregiverAPage);
      const knownFaces = new KnownFacesPage(caregiverAPage);
      const personName = qaName('[QA-PHAT]', 'Del');
      const validFacePath = resolveValidFaceImagePath();

      await knownFaces.goto(sidebar);

      try {
        const createRes = await knownFaces.createFace({
          personName,
          relationship: 'Hàng xóm',
          files: validFacePath,
        });
        expect(createRes.status()).toBe(201);

        await knownFaces.openDeleteDialog(personName);
        await expect(knownFaces.deleteDialog).toContainText(
          'Dữ liệu khuôn mặt sẽ bị xóa vĩnh viễn và không thể khôi phục.',
        );
        await knownFaces.cancelDeleteButton.click();
        await expect(knownFaces.deleteDialog).toBeHidden();
        await knownFaces.expectCardVisible(personName);

        const deleteRes = await knownFaces.confirmDelete(personName);
        expect([202, 204]).toContain(deleteRes.status());

        await expect(knownFaces.deleteDialog).toBeHidden();
        await expect(knownFaces.noticeBanner).toContainText(/Đã xóa/);
        await knownFaces.expectCardAbsent(personName);

        await knownFaces.reloadAndNavigate(sidebar);
        await knownFaces.expectCardAbsent(personName);
      } finally {
        await knownFaces.cleanupByNames([personName]);
      }
    });

    test('E2E-C3-004: Duplicate known face personName returns 409 conflict without closing modal', async ({
      caregiverAPage,
    }) => {
      const sidebar = new SidebarNav(caregiverAPage);
      const knownFaces = new KnownFacesPage(caregiverAPage);
      const personName = qaName('[QA-PHAT]', 'Dup');
      const validFacePath = resolveValidFaceImagePath();

      await knownFaces.goto(sidebar);

      try {
        const firstRes = await knownFaces.createFace({
          personName,
          relationship: 'Người thân',
          files: validFacePath,
        });
        expect(firstRes.status()).toBe(201);

        const dupRes = await knownFaces.createFace({
          personName,
          relationship: 'Trùng tên',
          files: validFacePath,
        });
        expect(dupRes.status()).toBe(409);

        await expect(knownFaces.formDialog).toBeVisible();
        await expect(knownFaces.formError).toBeVisible();
        await expect(knownFaces.formError).toContainText('Tên người quen đã tồn tại.');

        await knownFaces.cancelFormButton.click();
        await expect(knownFaces.formDialog).toBeHidden();
      } finally {
        await knownFaces.cleanupByNames([personName]);
      }
    });
    test('E2E-C3-005: Known face form validation & BVA (name required, 0/5 to 5/5 image limit)', async ({
      caregiverAPage,
    }) => {
      const sidebar = new SidebarNav(caregiverAPage);
      const knownFaces = new KnownFacesPage(caregiverAPage);

      await knownFaces.goto(sidebar);
      await knownFaces.openAddModal();

      await expect(knownFaces.uploadCounterLabel(0)).toBeVisible();
      await expect(knownFaces.submitCreateButton).toBeDisabled();

      await knownFaces.nameInput.fill(qaName('[QA-PHAT]', 'BVA'));
      await expect(knownFaces.submitCreateButton).toBeDisabled();

      await knownFaces.fileInput.setInputFiles(BVA_SAMPLE_PATHS[0]!);
      await expect(knownFaces.previewCards()).toHaveCount(1);
      await expect(knownFaces.uploadCounterLabel(1)).toBeVisible();

      await knownFaces.nameInput.fill('   ');
      await expect(knownFaces.submitCreateButton).toBeDisabled();

      await knownFaces.nameInput.fill(qaName('[QA-PHAT]', 'BVA'));
      await expect(knownFaces.submitCreateButton).toBeEnabled();

      await knownFaces.fileInput.setInputFiles(BVA_SAMPLE_PATHS.slice(1));
      await expect(knownFaces.previewCards()).toHaveCount(5);
      await expect(knownFaces.uploadCounterLabel(5)).toBeVisible();
      await expect(knownFaces.addForm.getByText('Đã chọn đủ 5 ảnh')).toBeVisible();
      await expect(knownFaces.fileInput).toBeDisabled();

      await knownFaces.removePreviewButton('bva-sample-5.png').click();
      await expect(knownFaces.previewCards()).toHaveCount(4);
      await expect(knownFaces.uploadCounterLabel(4)).toBeVisible();
      await expect(knownFaces.addForm.getByText('Chọn ảnh từ thiết bị')).toBeVisible();
      await expect(knownFaces.fileInput).toBeEnabled();

      await knownFaces.cancelFormButton.click();
      await expect(knownFaces.formDialog).toBeHidden();
    });

    test('E2E-C3-006: Negative upload rejects .txt file with 400 INVALID_IMAGE without crash', async ({
      caregiverAPage,
    }) => {
      const sidebar = new SidebarNav(caregiverAPage);
      const knownFaces = new KnownFacesPage(caregiverAPage);

      await knownFaces.goto(sidebar);
      await knownFaces.openAddModal();

      await knownFaces.nameInput.fill(qaName('[QA-PHAT]', 'TxtNeg'));
      await knownFaces.fileInput.setInputFiles(INVALID_TXT_PATH);

      const response = await knownFaces.submitAddFormExpectingResponse();
      expect(response.status()).toBe(400);

      await expect(knownFaces.formDialog).toBeVisible();
      await expect(knownFaces.formError).toBeVisible();
      await expect(knownFaces.formError).toContainText(/JPEG|PNG|WebP|không hợp lệ|ảnh/i);

      await knownFaces.cancelFormButton.click();
      await expect(knownFaces.formDialog).toBeHidden();
    });

    test('E2E-C3-007: Negative upload rejects corrupt .jpg (400) and no-face PNG (422 NO_FACE_DETECTED)', async ({
      caregiverAPage,
    }) => {
      const sidebar = new SidebarNav(caregiverAPage);
      const knownFaces = new KnownFacesPage(caregiverAPage);

      await knownFaces.goto(sidebar);
      await knownFaces.openAddModal();

      await knownFaces.nameInput.fill(qaName('[QA-PHAT]', 'NegImg'));
      await knownFaces.fileInput.setInputFiles(CORRUPT_JPG_PATH);

      const corruptRes = await knownFaces.submitAddFormExpectingResponse();
      expect(corruptRes.status()).toBe(400);
      await expect(knownFaces.formError).toBeVisible();
      await expect(knownFaces.formError).toContainText(
        /JPEG|PNG|WebP|Không đọc được ảnh|không hợp lệ/i,
      );

      await knownFaces.removePreviewButton('corrupt-image.jpg').click();
      await knownFaces.fileInput.setInputFiles(NO_FACE_PNG_PATH);

      const noFaceRes = await knownFaces.submitAddFormExpectingResponse();
      expect(noFaceRes.status()).toBe(422);
      await expect(knownFaces.formError).toContainText(
        'Mỗi ảnh đăng ký phải chứa đúng một khuôn mặt.',
      );
      await expect(knownFaces.previewNoFaceAlert('no-face-blank.png')).toBeVisible();

      await knownFaces.cancelFormButton.click();
      await expect(knownFaces.formDialog).toBeHidden();
    });
  });

  test.describe('Household Isolation (Household A vs Household B)', () => {
    test('E2E-C3-008: Household isolation keeps Household B known faces hidden from Household A', async ({
      browser,
    }) => {
      test.skip(
        !existsSync(authStatePath('caregiver-b')),
        'Blocked: missing E2E_CAREGIVER_B_EMAIL / E2E_CAREGIVER_B_PASSWORD for second household isolation test',
      );

      const contextB = await createRoleContext(browser, 'caregiver-b');
      const contextA = await createRoleContext(browser, 'caregiver-a');
      const caregiverBPage = await contextB.newPage();
      const caregiverAPage = await contextA.newPage();
      const sidebarB = new SidebarNav(caregiverBPage);
      const knownFacesB = new KnownFacesPage(caregiverBPage);
      const sidebarA = new SidebarNav(caregiverAPage);
      const knownFacesA = new KnownFacesPage(caregiverAPage);
      const personName = qaName('[QA-PHAT]', 'Iso');
      const validFacePath = resolveValidFaceImagePath();

      try {
        await knownFacesB.goto(sidebarB);
        const createRes = await knownFacesB.createFace({
          personName,
          relationship: 'Cô/Dì',
          files: validFacePath,
        });
        expect(createRes.status()).toBe(201);
        await knownFacesB.expectCardVisible(personName);

        await knownFacesA.goto(sidebarA);
        await knownFacesA.expectCardAbsent(personName);
      } finally {
        await knownFacesB.cleanupByNames([personName]);
        await contextA.close();
        await contextB.close();
      }
    });
  });

  test.describe('RBAC, Events & Live Tracking Controls', () => {
    test('E2E-C3-009: RBAC hides known-faces from Viewer and Admin and blocks Viewer POST with 403', async ({
      viewerPage,
      adminPage,
    }) => {
      const viewerSidebar = new SidebarNav(viewerPage);
      const adminSidebar = new SidebarNav(adminPage);

      let discoveredApiBase: string | null = null;
      const apiCapture = (url: string) => {
        if (!discoveredApiBase && url.includes('/api/v1/')) {
          discoveredApiBase = url.slice(0, url.indexOf('/api/v1/') + '/api/v1'.length);
        }
      };
      viewerPage.on('request', (req) => apiCapture(req.url()));

      await viewerSidebar.gotoDashboard();
      await viewerSidebar.expectRole('VIEWER');
      await viewerSidebar.expectVisibleNavIds(['dashboard', 'playback', 'events', 'settings']);
      await viewerSidebar.expectHiddenNavIds([
        'known-faces',
        'cameras',
        'zones',
        'wellness',
        'family',
      ]);

      const knownFacesEndpoint = `${discoveredApiBase ?? new URL('/api/v1', viewerPage.url()).toString()}/known-faces`;
      const viewerPostStatus = await viewerPage.evaluate(async (endpoint: string) => {
        const token = window.sessionStorage.getItem('camerai_access_token');
        const form = new FormData();
        form.append('personName', '[QA-PHAT] Viewer Forbidden');
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          body: form,
        });
        return response.status;
      }, knownFacesEndpoint);
      expect(viewerPostStatus).toBe(403);

      await adminSidebar.gotoDashboard();
      await adminSidebar.expectRole('ADMIN');
      await adminSidebar.expectHiddenNavIds(['known-faces', 'cameras', 'zones']);
    });

    test('E2E-C3-010: Caregiver filters UNKNOWN_PERSON and PERSON_DETECTED events on Staging', async ({
      caregiverAPage,
    }) => {
      const sidebar = new SidebarNav(caregiverAPage);
      const tracking = new FaceTrackingPage(caregiverAPage);

      await tracking.gotoCaregiverEvents(sidebar);

      await tracking.selectNotificationTypeFilter('Người lạ');
      const strangerCount = await tracking.notificationRows.count();
      if (strangerCount > 0) {
        await expect(tracking.notificationRows.first()).toContainText('Phát hiện người lạ');
        await tracking.notificationRows.first().click();
        await expect(tracking.detailDialog).toBeVisible();
        await expect(tracking.detailValue('Nhận diện người')).toHaveText(
          /^(Người lạ|Người quen|Chưa xác định được|Chưa phân tích)$/,
        );
        await expect(tracking.detailValue('Người quen khớp')).toBeVisible();
        await tracking.closeDetailModal();
      } else {
        await expect(tracking.notificationEmpty).toBeVisible();
      }

      await tracking.selectNotificationTypeFilter('Phát hiện người');
      const personCount = await tracking.notificationRows.count();
      if (personCount > 0) {
        await expect(tracking.notificationRows.first()).toContainText('Phát hiện người');
        await tracking.notificationRows.first().click();
        await expect(tracking.detailDialog).toBeVisible();
        await expect(tracking.detailValue('Nhận diện người')).toHaveText(
          /^(Người lạ|Người quen|Chưa xác định được|Chưa phân tích)$/,
        );
        await expect(tracking.detailValue('Người quen khớp')).toBeVisible();
        await tracking.closeDetailModal();
      } else {
        await expect(tracking.notificationEmpty).toBeVisible();
      }
    });

    test('E2E-C3-011: Viewer EventCard & EventDetailModal render deterministic KNOWN and UNKNOWN badges', async ({
      viewerPage,
    }) => {
      const knownId = '01950000-0000-7000-8000-00000000c301';
      const unknownId = '01950000-0000-7000-8000-00000000c302';
      const nowIso = new Date().toISOString();

      const knownEvent = {
        id: knownId,
        eventType: 'PERSON_DETECTED',
        status: 'LOGGED_ONLY',
        priority: 'P3',
        confidence: 0.94,
        isFalseAlarm: false,
        detectedAt: nowIso,
        thumbnailUrl: null,
        camera: { id: '01950000-0000-7000-8000-00000000ca01', name: 'Phòng khách' },
        zone: { id: '01950000-0000-7000-8000-000000002001', name: 'Cửa chính' },
        personStatus: 'KNOWN',
        matchedPersonName: '[QA-PHAT] Minh',
      };

      const unknownEvent = {
        id: unknownId,
        eventType: 'UNKNOWN_PERSON',
        status: 'DETECTED',
        priority: 'P2',
        confidence: 0.89,
        isFalseAlarm: false,
        detectedAt: nowIso,
        thumbnailUrl: null,
        camera: { id: '01950000-0000-7000-8000-00000000ca01', name: 'Phòng khách' },
        zone: { id: '01950000-0000-7000-8000-000000002001', name: 'Cửa chính' },
        personStatus: 'UNKNOWN',
        matchedPersonName: null,
      };

      await viewerPage.route('**/api/v1/events**', async (route) => {
        const url = route.request().url();
        if (url.includes('/events/stream') || url.includes('/events/stats')) {
          await route.continue();
          return;
        }
        if (
          url.includes(`/events/${knownId}/notifications`) ||
          url.includes(`/events/${unknownId}/notifications`)
        ) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ data: [] }),
          });
          return;
        }
        if (url.includes(`/events/${knownId}`)) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ...knownEvent,
              source: 'FRIGATE',
              trackId: 'track-c3-known',
              aiModelVersion: 'face-v1',
              aiProcessedAt: nowIso,
              media: [],
              aiResults: [],
              statusHistory: [],
            }),
          });
          return;
        }
        if (url.includes(`/events/${unknownId}`)) {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              ...unknownEvent,
              source: 'FRIGATE',
              trackId: 'track-c3-unknown',
              aiModelVersion: 'face-v1',
              aiProcessedAt: nowIso,
              media: [],
              aiResults: [],
              statusHistory: [],
            }),
          });
          return;
        }
        if (route.request().method() === 'GET') {
          const isPending = url.includes('notificationState=pending');
          const list = isPending ? [unknownEvent] : [knownEvent, unknownEvent];
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              data: list,
              meta: { total: list.length, page: 1, pageSize: 100 },
            }),
          });
          return;
        }
        await route.continue();
      });

      const sidebar = new SidebarNav(viewerPage);
      const tracking = new FaceTrackingPage(viewerPage);

      try {
        await tracking.gotoViewerEvents(sidebar);

        const knownCard = tracking.eventCardByTitle('Phát hiện người');
        await expect(knownCard).toBeVisible();
        await expect(knownCard).toContainText('Phát hiện người 94%');
        await expect(knownCard).toContainText('Nhận ra [QA-PHAT] Minh');

        const unknownCard = tracking.eventCardByTitle('Phát hiện người chưa xác định');
        await expect(unknownCard).toBeVisible();
        await expect(unknownCard).toContainText('Người lạ');

        await tracking.openCardDetail(knownCard);
        await expect(tracking.detailValue('Nhận diện người')).toHaveText('Người quen');
        await expect(tracking.detailValue('Người quen khớp')).toHaveText('[QA-PHAT] Minh');
        await tracking.closeDetailModal();

        await tracking.openCardDetail(unknownCard);
        await expect(tracking.detailValue('Nhận diện người')).toHaveText('Người lạ');
        await expect(tracking.detailValue('Người quen khớp')).toHaveText('Không');
        await tracking.closeDetailModal();
      } finally {
        await viewerPage.unroute('**/api/v1/events**');
      }
    });

    test('E2E-C3-012: Camera viewport debug & grid AI box / OSD tracking controls behave cleanly', async ({
      caregiverAPage,
    }) => {
      const sidebar = new SidebarNav(caregiverAPage);
      const tracking = new FaceTrackingPage(caregiverAPage);

      await tracking.gotoCameras(sidebar);
      await tracking.verifyListDebugControlsAndStream();

      await tracking.gridModeButton.click();
      await expect(tracking.gridToolbar).toBeVisible();
      await tracking.toggleAndRestore(tracking.osdToggleButton, 'BẬT', 'TẮT');
      await tracking.toggleAndRestore(tracking.aiBoxToggleButton, 'BẬT', 'TẮT');

      await tracking.listModeButton.click();
      await expect(tracking.listModeButton).toHaveAttribute('aria-pressed', 'true');
    });
  });
});
