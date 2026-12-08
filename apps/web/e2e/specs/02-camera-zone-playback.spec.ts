import { expect, qaName, test } from '../fixtures/auth.fixture';
import { CamerasPage } from '../pages/cameras.page';
import { PlaybackPage } from '../pages/playback.page';
import { CAREGIVER_NAV_TITLES, SidebarNav, VIEWER_NAV_TITLES } from '../pages/sidebar-nav.page';
import { ZonesPage } from '../pages/zones.page';

const QA_PREFIX = '[QA-NHAN]';

// Keep tests in this file serial so Household A camera/zone mutations do not collide across parallel workers
test.describe.configure({ mode: 'serial' });

test.describe('Cụm 2 — Camera Sources, Live Preview & Settings (Caregiver A)', () => {
  test('E2E-C2-001: Mở tab Camera trực tiếp, hiển thị KPI và CameraStatusBadge của Camera 1', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const camerasPage = new CamerasPage(caregiverAPage);

    await nav.gotoDashboard();
    await nav.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
    await camerasPage.expectLoaded();

    const defaultCamCard = camerasPage.cameraCard('Camera 1');
    await expect(defaultCamCard).toBeVisible({ timeout: 15_000 });
    await expect(defaultCamCard.getByText(/Đã bật|Đã tắt/)).toBeVisible();
  });

  test('E2E-C2-002: Validation tên camera rỗng và khoảng trắng trong dialog Thêm camera', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const camerasPage = new CamerasPage(caregiverAPage);

    await nav.gotoDashboard();
    await nav.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
    await camerasPage.expectLoaded();

    await camerasPage.openAddCameraDialog();
    const nameInput = camerasPage.addCameraDialog.locator('input[name="name"]');
    const submitButton = camerasPage.addCameraDialog.getByRole('button', { name: /Tạo camera/ });

    // Empty submission triggers browser required constraint
    await submitButton.click();
    const isMissingValue = await nameInput.evaluate(
      (el) => (el as HTMLInputElement).validity.valueMissing,
    );
    expect(isMissingValue).toBe(true);
    await expect(camerasPage.addCameraDialog).toBeVisible();

    // Whitespace-only name is rejected without closing modal
    await nameInput.fill('   ');
    await submitButton.click();
    await expect(camerasPage.addCameraDialog).toBeVisible();
    const trimmedValid = await nameInput.evaluate((el) => (el as HTMLInputElement).value.trim());
    expect(trimmedValid).toBe('');

    await camerasPage.addCameraDialog.getByRole('button', { name: 'Hủy' }).click();
    await expect(camerasPage.addCameraDialog).toBeHidden();
  });

  test('E2E-C2-003: Tạo camera mới [QA-NHAN], xác nhận reload vẫn giữ và cleanup sạch', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const camerasPage = new CamerasPage(caregiverAPage);
    const camName = qaName(QA_PREFIX, 'CamCRUD');

    try {
      await nav.gotoDashboard();
      await nav.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
      await camerasPage.expectLoaded();

      await camerasPage.createCamera(camName);
      await camerasPage.selectCamera(camName);

      // Reload and navigate back to confirm DB persistence
      await caregiverAPage.reload({ waitUntil: 'domcontentloaded' });
      await nav.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
      await expect(camerasPage.cameraCard(camName)).toBeVisible({ timeout: 15_000 });
    } finally {
      await camerasPage.cleanupCameraByName(camName);
    }
  });

  test('E2E-C2-004: Kiểm tra sub-tabs nguồn phát và từ chối URL RTSP không hợp lệ', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const camerasPage = new CamerasPage(caregiverAPage);
    const camName = qaName(QA_PREFIX, 'CamSource');

    try {
      await nav.gotoDashboard();
      await nav.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
      await camerasPage.expectLoaded();
      await camerasPage.createCamera(camName);
      await camerasPage.selectCamera(camName);

      await camerasPage.openDetailTab(/Cấu hình nguồn phát/);
      const rtspTabButton = caregiverAPage.getByRole('button', { name: 'Nguồn RTSP Trực tiếp' });
      await expect(rtspTabButton).toBeVisible();
      await expect(
        caregiverAPage.getByRole('button', { name: 'Webcam Trình duyệt (WHIP)' }),
      ).toBeVisible();
      await expect(
        caregiverAPage.getByRole('button', { name: 'Phát lặp từ File Video' }),
      ).toBeVisible();
      await rtspTabButton.click();

      const rtspInput = caregiverAPage.getByPlaceholder(
        'rtsp://admin:password@192.168.1.100:554/stream1',
      );
      await expect(rtspInput).toBeVisible({ timeout: 10_000 });

      // Empty RTSP URL is blocked client-side by required constraint
      await rtspInput.fill('');
      await caregiverAPage.getByRole('button', { name: 'Lưu cấu hình RTSP' }).click();
      const missingRtsp = await rtspInput.evaluate(
        (el) => (el as HTMLInputElement).validity.valueMissing,
      );
      expect(missingRtsp).toBe(true);

      // Masked password sentinel '***' is blocked client-side without calling server
      await rtspInput.fill('rtsp://admin:***@192.168.1.99:554/stream1');
      await caregiverAPage.getByRole('button', { name: 'Lưu cấu hình RTSP' }).click();
      await expect(
        caregiverAPage
          .getByRole('main')
          .getByText(/\*\*\*|mật khẩu|nhập lại/i)
          .first(),
      ).toBeVisible({ timeout: 5_000 });

      // Switching source sub-tabs stays interactive without crashing UI
      await caregiverAPage.getByRole('button', { name: 'Webcam Trình duyệt (WHIP)' }).click();
      await caregiverAPage.getByRole('button', { name: 'Phát lặp từ File Video' }).click();
      await expect(
        caregiverAPage.getByRole('button', { name: /Lưu và kích hoạt nguồn Video|Lưu cấu hình/ }),
      ).toBeVisible();
    } finally {
      await camerasPage.cleanupCameraByName(camName);
    }
  });

  test('E2E-C2-005: Cập nhật cấu hình FPS trong CameraSettingsPanel và xác nhận reload giữ giá trị', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const camerasPage = new CamerasPage(caregiverAPage);
    const camName = qaName(QA_PREFIX, 'CamConfig');

    try {
      await nav.gotoDashboard();
      await nav.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
      await camerasPage.expectLoaded();
      await camerasPage.createCamera(camName);
      await camerasPage.selectCamera(camName);

      await camerasPage.openDetailTab('Cài đặt Frigate & Đồng bộ');
      const fpsInput = caregiverAPage.getByLabel('FPS detect');
      await expect(fpsInput).toBeVisible({ timeout: 10_000 });
      await fpsInput.fill('8');

      const patchPromise = caregiverAPage.waitForResponse(
        (res) => res.url().includes('/cameras/') && res.request().method() === 'PATCH',
      );
      await caregiverAPage.getByRole('button', { name: 'Lưu và đồng bộ Frigate' }).click();
      const patchRes = await patchPromise;
      expect(patchRes.ok()).toBeTruthy();

      await caregiverAPage.reload({ waitUntil: 'domcontentloaded' });
      await nav.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
      await camerasPage.selectCamera(camName);
      await camerasPage.openDetailTab('Cài đặt Frigate & Đồng bộ');
      await expect(caregiverAPage.getByLabel('FPS detect')).toHaveValue('8', {
        timeout: 10_000,
      });
    } finally {
      await camerasPage.cleanupCameraByName(camName);
    }
  });

  test('E2E-C2-006: Tìm kiếm, lọc trạng thái bật/tắt và chuyển chế độ Lưới toàn bộ cam (OSD/AI Box)', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const camerasPage = new CamerasPage(caregiverAPage);
    const camName = qaName(QA_PREFIX, 'CamGrid');

    try {
      await nav.gotoDashboard();
      await nav.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
      await camerasPage.expectLoaded();
      await camerasPage.createCamera(camName);

      await camerasPage.searchInput.fill(camName);
      await expect(camerasPage.cameraCard(camName)).toBeVisible();
      await camerasPage.searchInput.fill('');

      // Select created camera -> enable via "Bật camera" button -> filter under "Bật"
      await camerasPage.selectCamera(camName);
      const enableButton = caregiverAPage.getByRole('button', { name: 'Bật camera', exact: true });
      await expect(enableButton).toBeVisible({ timeout: 10_000 });
      const enablePromise = caregiverAPage.waitForResponse(
        (res) => res.url().includes('/state') && res.request().method() === 'PUT',
      );
      await enableButton.click();
      expect((await enablePromise).ok()).toBeTruthy();

      await camerasPage.applyFilter('Bật');
      await expect(camerasPage.cameraCard(camName)).toBeVisible();

      // Disable again via "Tắt camera" -> filter under "Tắt"
      const disableButton = caregiverAPage.getByRole('button', { name: 'Tắt camera', exact: true });
      await expect(disableButton).toBeVisible({ timeout: 10_000 });
      const disablePromise = caregiverAPage.waitForResponse(
        (res) => res.url().includes('/state') && res.request().method() === 'PUT',
      );
      await disableButton.click();
      expect((await disablePromise).ok()).toBeTruthy();

      await camerasPage.applyFilter('Tắt');
      await expect(camerasPage.cameraCard(camName)).toBeVisible();
      await camerasPage.applyFilter('Tất cả');

      // Switch to grid view and exercise layout / OSD / AI Box toggles
      await camerasPage.switchToGridAndToggleControls();
      await camerasPage.gridToolbar.getByRole('button', { name: 'Lưới 2x2' }).click();
      await camerasPage.gridToolbar.getByRole('button', { name: /OSD:/ }).click();
      await camerasPage.gridToolbar.getByRole('button', { name: /AI Box:/ }).click();
      await camerasPage.switchToList();
      await expect(camerasPage.cameraCard('Camera 1')).toBeVisible();
    } finally {
      await camerasPage.cleanupCameraByName(camName);
    }
  });
});

test.describe('Cụm 2 — M4 Zones CRUD & Polygon BVA (Caregiver A)', () => {
  test('E2E-C2-007: Mở tab Khu vực giám sát, tải snapshot Camera 1 và bật nút Thêm vùng', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const zonesPage = new ZonesPage(caregiverAPage);

    await nav.gotoDashboard();
    await nav.goTo('zones', CAREGIVER_NAV_TITLES.zones);
    await zonesPage.waitForReadyWithSnapshot('Camera 1');
  });

  test('E2E-C2-008: Boundary Polygon < 3 đỉnh bị chặn lưu và hiện cảnh báo Cần ít nhất 3 đỉnh', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const zonesPage = new ZonesPage(caregiverAPage);

    try {
      await nav.gotoDashboard();
      await nav.goTo('zones', CAREGIVER_NAV_TITLES.zones);
      await zonesPage.waitForReadyWithSnapshot('Camera 1');

      await zonesPage.startAddZone();
      await zonesPage.zoneNameInput.fill(qaName(QA_PREFIX, 'BVAZone'));
      await zonesPage.drawPolygonPoints([
        [0.25, 0.25],
        [0.65, 0.25],
      ]);

      await expect(caregiverAPage.getByText('2 đỉnh').first()).toBeVisible();
      await expect(caregiverAPage.getByText('Cần ít nhất 3 đỉnh.').first()).toBeVisible();
      await expect(zonesPage.saveZoneButton).toBeDisabled();
    } finally {
      await zonesPage.cancelDraftIfOpen();
      await zonesPage.cleanupZonesByPrefix(QA_PREFIX);
    }
  });

  test('E2E-C2-009: Tạo Zone mới (RESTRICTED), reload giữ nguyên, sửa sang REST_AREA và xóa qua DeleteZoneDialog', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const zonesPage = new ZonesPage(caregiverAPage);
    const initialName = qaName(QA_PREFIX, 'Zone');
    const updatedName = `${initialName}-Edit`;

    try {
      await nav.gotoDashboard();
      await nav.goTo('zones', CAREGIVER_NAV_TITLES.zones);
      await zonesPage.waitForReadyWithSnapshot('Camera 1');

      await zonesPage.startAddZone();
      await zonesPage.drawPolygonPoints([
        [0.2, 0.2],
        [0.6, 0.2],
        [0.6, 0.6],
        [0.2, 0.6],
      ]);
      await expect(caregiverAPage.getByText('4 đỉnh').first()).toBeVisible();

      await zonesPage.zoneNameInput.fill(initialName);
      await zonesPage.zoneTypeSelect.selectOption('RESTRICTED');
      await zonesPage.saveZone('POST');
      await expect(zonesPage.zoneItem(initialName)).toBeVisible({ timeout: 10_000 });

      // Reload page to confirm Zone persistence
      await caregiverAPage.reload({ waitUntil: 'domcontentloaded' });
      await nav.goTo('zones', CAREGIVER_NAV_TITLES.zones);
      await zonesPage.waitForReadyWithSnapshot('Camera 1');
      await expect(zonesPage.zoneItem(initialName)).toBeVisible({ timeout: 15_000 });

      // Select & update Zone type -> REST_AREA
      await zonesPage.zoneItem(initialName).click();
      await expect(zonesPage.editZoneButton).toBeVisible();
      await zonesPage.editZoneButton.click();
      await zonesPage.zoneNameInput.fill(updatedName);
      await zonesPage.zoneTypeSelect.selectOption('REST_AREA');
      await zonesPage.saveZone('PATCH');
      await expect(zonesPage.zoneItem(updatedName)).toBeVisible({ timeout: 10_000 });

      // Cancel DeleteZoneDialog first, verify zone remains, then confirm delete
      await zonesPage.zoneItem(updatedName).click();
      await zonesPage.triggerDeleteDialog(false);
      await expect(zonesPage.zoneItem(updatedName)).toBeVisible();

      await zonesPage.triggerDeleteDialog(true);
      await expect(zonesPage.zoneItem(updatedName)).toHaveCount(0);
    } finally {
      await zonesPage.cancelDraftIfOpen();
      await zonesPage.cleanupZonesByPrefix(QA_PREFIX);
    }
  });

  test('E2E-C2-010: Thao tác Hoàn tác điểm / Xóa đỉnh cuối cập nhật lại trạng thái hợp lệ của polygon', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const zonesPage = new ZonesPage(caregiverAPage);

    try {
      await nav.gotoDashboard();
      await nav.goTo('zones', CAREGIVER_NAV_TITLES.zones);
      await zonesPage.waitForReadyWithSnapshot('Camera 1');

      await zonesPage.startAddZone();
      await zonesPage.zoneNameInput.fill(qaName(QA_PREFIX, 'UndoZone'));
      await zonesPage.drawPolygonPoints([
        [0.3, 0.3],
        [0.6, 0.3],
        [0.45, 0.6],
      ]);

      await expect(caregiverAPage.getByText('3 đỉnh').first()).toBeVisible();
      await expect(zonesPage.saveZoneButton).toBeEnabled();

      // Undo last point -> drops to 2 vertices -> Save blocked
      await expect(zonesPage.undoVertexButton).toBeEnabled();
      await zonesPage.undoVertexButton.click();
      await expect(caregiverAPage.getByText('2 đỉnh').first()).toBeVisible();
      await expect(zonesPage.saveZoneButton).toBeDisabled();

      // Draw 3rd point again -> Save re-enabled
      await zonesPage.drawPolygonPoints([[0.45, 0.65]]);
      await expect(caregiverAPage.getByText('3 đỉnh').first()).toBeVisible();
      await expect(zonesPage.saveZoneButton).toBeEnabled();
    } finally {
      await zonesPage.cancelDraftIfOpen();
      await zonesPage.cleanupZonesByPrefix(QA_PREFIX);
    }
  });
});

test.describe('Cụm 2 — Playback Timeline, Recordings & Resilience (Caregiver A)', () => {
  test('E2E-C2-011: Mở tab Xem lại thời gian với ngày chưa có bản ghi hiển thị EmptyState và khóa nút Phát', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const playbackPage = new PlaybackPage(caregiverAPage);

    await nav.gotoDashboard();
    await nav.goTo('playback', CAREGIVER_NAV_TITLES.playback);
    await playbackPage.expectLoaded();

    await expect(
      caregiverAPage.getByText(/Không có dữ liệu trong ngày này|Ngày này chưa có dữ liệu/).first(),
    ).toBeVisible({ timeout: 15_000 });
    await expect(playbackPage.playPauseButton).toBeDisabled();
  });

  test('E2E-C2-012: Chọn ngày 2026-12-05 có dữ liệu thật trên Staging, zoom timeline và điều khiển PlaybackPlayer', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const playbackPage = new PlaybackPage(caregiverAPage);

    await nav.gotoDashboard();
    await nav.goTo('playback', CAREGIVER_NAV_TITLES.playback);
    await playbackPage.expectLoaded();

    await playbackPage.selectPreviousWeekDay('5');
    await expect(caregiverAPage.getByRole('region', { name: /Bản ghi Camera 1/ })).toBeVisible({
      timeout: 15_000,
    });

    await playbackPage.setTimelineZoom('1 giờ');
    await playbackPage.setTimelineZoom('15 phút');
    await playbackPage.setTimelineZoom('Cả ngày');

    await expect(playbackPage.playPauseButton).toBeEnabled({ timeout: 15_000 });
    await playbackPage.speedSelect.selectOption('2');
    await expect(playbackPage.speedSelect).toHaveValue('2');
    await playbackPage.speedSelect.selectOption('1');
    await playbackPage.stepForward10sButton.click();
    await playbackPage.nextSegmentButton.click();
  });

  test('E2E-C2-013: Tìm kiếm kênh camera, bật/tắt kênh xem lại và lọc khung giờ Từ/Đến', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const playbackPage = new PlaybackPage(caregiverAPage);

    await nav.gotoDashboard();
    await nav.goTo('playback', CAREGIVER_NAV_TITLES.playback);
    await playbackPage.expectLoaded();

    await playbackPage.channelSearchInput.fill('Camera 1');
    const camCheckbox = playbackPage.channelCheckbox('Camera 1');
    await expect(camCheckbox).toBeVisible();
    await expect(camCheckbox).toBeChecked();

    await camCheckbox.uncheck();
    await expect(camCheckbox).not.toBeChecked();
    await camCheckbox.check();
    await expect(camCheckbox).toBeChecked();
    await playbackPage.channelSearchInput.fill('');

    await playbackPage.channelsAside
      .getByRole('textbox', { name: 'Từ', exact: true })
      .fill('08:00');
    await playbackPage.channelsAside
      .getByRole('textbox', { name: 'Đến', exact: true })
      .fill('18:00');
    await playbackPage.channelsAside.getByRole('button', { name: 'Áp dụng' }).click();
    await playbackPage.channelsAside.getByRole('button', { name: 'Cả ngày' }).click();
  });

  test('E2E-C2-014: Giả lập lỗi HTTP 500 từ recordings API và phục hồi khi bấm Cập nhật dữ liệu bản ghi', async ({
    caregiverAPage,
  }) => {
    const nav = new SidebarNav(caregiverAPage);
    const playbackPage = new PlaybackPage(caregiverAPage);

    const initialLoadPromise = caregiverAPage.waitForResponse(
      (res) => res.url().includes('/recordings') && res.request().method() === 'GET',
      { timeout: 20_000 },
    );
    await nav.gotoDashboard();
    await nav.goTo('playback', CAREGIVER_NAV_TITLES.playback);
    await initialLoadPromise;
    await playbackPage.expectLoaded();

    let interceptActive = true;
    await caregiverAPage.route('**/api/v1/playback/cameras/*/recordings*', async (route) => {
      if (interceptActive) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'INTERNAL_ERROR', message: 'Simulated outage' } }),
        });
        return;
      }
      await route.continue();
    });

    try {
      await playbackPage.refreshButton.click();
      await expect(
        caregiverAPage.locator('[role="alert"], button:has-text("Thử lại")').first(),
      ).toBeVisible({
        timeout: 10_000,
      });

      interceptActive = false;
      const recoveryPromise = caregiverAPage.waitForResponse(
        (res) => res.url().includes('/recordings') && res.status() === 200,
        { timeout: 25_000 },
      );
      await playbackPage.refreshButton.click();
      await recoveryPromise;
      await expect(playbackPage.monitorRegion).toBeVisible();
    } finally {
      await caregiverAPage.unroute('**/api/v1/playback/cameras/*/recordings*');
    }
  });
});

test.describe('Cụm 2 — Phân quyền Viewer & Cô lập hộ đa người dùng', () => {
  test('E2E-C2-015: Viewer xem được tab Xem lại trong hộ và không thấy điều hướng cấu hình Camera / Zones', async ({
    viewerPage,
  }) => {
    const nav = new SidebarNav(viewerPage);
    const playbackPage = new PlaybackPage(viewerPage);

    await nav.gotoDashboard();
    await nav.expectVisibleNavIds(['dashboard', 'events', 'playback']);
    await nav.expectHiddenNavIds(['cameras', 'zones', 'known-faces', 'wellness', 'family']);

    await nav.goTo('playback', VIEWER_NAV_TITLES.playback);
    await playbackPage.expectLoaded();
    await expect(playbackPage.channelCheckbox('Camera 1')).toBeVisible({ timeout: 15_000 });
    await expect(viewerPage.getByRole('button', { name: /Thêm camera/ })).toHaveCount(0);
    await expect(viewerPage.getByRole('button', { name: /Thêm vùng/ })).toHaveCount(0);
  });

  test('E2E-C2-016: Cô lập hộ — Caregiver B không nhìn thấy camera [QA-NHAN] do Caregiver A tạo', async ({
    caregiverAPage,
    caregiverBPage,
  }) => {
    const navA = new SidebarNav(caregiverAPage);
    const camerasA = new CamerasPage(caregiverAPage);
    const navB = new SidebarNav(caregiverBPage);
    const camerasB = new CamerasPage(caregiverBPage);
    const isolatedCam = qaName(QA_PREFIX, 'TenantIso');

    try {
      await navA.gotoDashboard();
      await navA.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
      await camerasA.expectLoaded();
      await camerasA.createCamera(isolatedCam);

      await navB.gotoDashboard();
      await navB.goTo('cameras', CAREGIVER_NAV_TITLES.cameras);
      await camerasB.expectLoaded();
      await expect(camerasB.cameraCard(isolatedCam)).toHaveCount(0);
    } finally {
      await camerasA.cleanupCamerasByPrefix(QA_PREFIX);
    }
  });
});
