import { createRoleContext, expect, test } from '../fixtures/auth.fixture';
import { AdminConsolePage } from '../pages/admin-console.page';
import { AiModulesPage } from '../pages/ai-modules.page';
import {
  SidebarNav,
  type AdminNavId,
  type CaregiverNavId,
  type ViewerNavId,
} from '../pages/sidebar-nav.page';

const ADMIN_NAV_IDS: readonly AdminNavId[] = [
  'dashboard',
  'admin-accounts',
  'admin-services',
  'admin-resources',
  'admin-audit',
  'admin-settings',
];

const CAREGIVER_NAV_IDS: readonly CaregiverNavId[] = [
  'dashboard',
  'cameras',
  'playback',
  'events',
  'known-faces',
  'zones',
  'wellness',
  'family',
  'settings',
];

const VIEWER_NAV_IDS: readonly ViewerNavId[] = ['dashboard', 'playback', 'events', 'settings'];

test.describe('Cluster 1 (ĐA) — Xác thực, cô lập hộ gia đình & Admin Console', () => {
  test('E2E-C1-001: /login hỗ trợ bật/tắt hiển thị mật khẩu, hiện #login-error khi sai thông tin và chuyển hướng về / khi đăng nhập hợp lệ', async ({
    loginPage,
    page,
  }) => {
    const email = process.env.E2E_CAREGIVER_A_EMAIL?.trim();
    const password = process.env.E2E_CAREGIVER_A_PASSWORD;
    expect(email, 'E2E_CAREGIVER_A_EMAIL must be configured').toBeTruthy();
    expect(password, 'E2E_CAREGIVER_A_PASSWORD must be configured').toBeTruthy();

    await loginPage.goto();
    await expect(loginPage.passwordInput).toHaveAttribute('type', 'password');
    await loginPage.togglePasswordButton.click();
    await expect(loginPage.passwordInput).toHaveAttribute('type', 'text');
    await loginPage.togglePasswordButton.click();
    await expect(loginPage.passwordInput).toHaveAttribute('type', 'password');

    // Chỉ thử 1 lần thất bại an toàn với email không tồn tại (không bao giờ làm khóa tài khoản dùng chung).
    await loginPage.login('qa-da-invalid-login@example.test', 'WrongPass123!');
    await loginPage.expectError(/Email hoặc mật khẩu không đúng|Không kết nối được hệ thống/);

    await loginPage.loginAndWaitForDashboard(email!, password!);
    const sidebar = new SidebarNav(page);
    await sidebar.waitForReady();
    await sidebar.expectRole('CAREGIVER');
  });

  test('E2E-C1-002: Phiên đăng nhập được giữ lại sau khi tải lại F5 và nút Đăng xuất xóa sessionStorage rồi chuyển hướng về /login', async ({
    browser,
  }) => {
    const context = await createRoleContext(browser, 'caregiver-a');
    const page = await context.newPage();
    try {
      const sidebar = new SidebarNav(page);
      await sidebar.gotoDashboard();
      await sidebar.expectRole('CAREGIVER');

      await page.reload();
      await sidebar.waitForReady();
      await sidebar.expectRole('CAREGIVER');

      const hasSessionBeforeLogout = await page.evaluate(() => {
        const keys = Object.keys(window.sessionStorage);
        return (
          window.sessionStorage.getItem('camerai_access_token') !== null ||
          keys.some((k) => k.startsWith('oidc.user:'))
        );
      });
      expect(hasSessionBeforeLogout).toBe(true);

      await sidebar.logout();

      const hasSessionAfterLogout = await page.evaluate(() => {
        const keys = Object.keys(window.sessionStorage);
        return (
          window.sessionStorage.getItem('camerai_access_token') !== null ||
          keys.some((k) => k.startsWith('oidc.user:'))
        );
      });
      expect(hasSessionAfterLogout).toBe(false);
    } finally {
      await context.close();
    }
  });

  test('E2E-C1-003: /auth/callback khi thiếu tham số hoặc có query param lỗi sẽ hiển thị trạng thái lỗi dự phòng', async ({
    page,
  }) => {
    await page.goto('/auth/callback');
    await expect(
      page.getByText('Không hoàn tất được đăng nhập. Hãy quay về trang đăng nhập và thử lại.'),
    ).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/auth/callback');

    await page.goto('/auth/callback?error=access_denied&error_description=denied');
    await expect(
      page.getByText('Không hoàn tất được đăng nhập. Hãy quay về trang đăng nhập và thử lại.'),
    ).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/auth/callback');
  });

  test('E2E-C1-004: SidebarNav RBAC hiển thị đúng 6 mục điều hướng Admin cho vai trò ADMIN', async ({
    adminPage,
  }) => {
    const sidebar = new SidebarNav(adminPage);
    await sidebar.gotoDashboard();
    await sidebar.expectRole('ADMIN');
    await sidebar.expectVisibleNavIds(ADMIN_NAV_IDS);
    await expect(sidebar.navRegion.locator('button[data-value]')).toHaveCount(6);
    await sidebar.expectHiddenNavIds(['cameras', 'zones', 'known-faces', 'family', 'wellness']);
  });

  test('E2E-C1-005: SidebarNav RBAC hiển thị đúng 9 mục điều hướng Caregiver cho vai trò CAREGIVER', async ({
    caregiverAPage,
  }) => {
    const sidebar = new SidebarNav(caregiverAPage);
    await sidebar.gotoDashboard();
    await sidebar.expectRole('CAREGIVER');
    await sidebar.expectVisibleNavIds(CAREGIVER_NAV_IDS);
    await expect(sidebar.navRegion.locator('button[data-value]')).toHaveCount(9);
    await sidebar.expectHiddenNavIds([
      'users',
      'admin-accounts',
      'admin-services',
      'admin-resources',
      'admin-audit',
      'admin-settings',
    ]);
  });

  test('E2E-C1-006: SidebarNav RBAC hiển thị đúng 4 mục điều hướng Viewer cho vai trò VIEWER', async ({
    viewerPage,
  }) => {
    const sidebar = new SidebarNav(viewerPage);
    await sidebar.gotoDashboard();
    await sidebar.expectRole('VIEWER');
    await sidebar.expectVisibleNavIds(VIEWER_NAV_IDS);
    await expect(sidebar.navRegion.locator('button[data-value]')).toHaveCount(4);
    await sidebar.expectHiddenNavIds([
      'cameras',
      'zones',
      'known-faces',
      'family',
      'wellness',
      'users',
      'admin-accounts',
    ]);
  });

  test('E2E-C1-007: Cô lập đa hộ gia đình tách biệt hoàn toàn dữ liệu giữa Caregiver A và Caregiver B', async ({
    caregiverAPage,
    caregiverBPage,
  }) => {
    const sidebarA = new SidebarNav(caregiverAPage);
    const sidebarB = new SidebarNav(caregiverBPage);

    await Promise.all([sidebarA.gotoDashboard(), sidebarB.gotoDashboard()]);
    await Promise.all([
      sidebarA.goTo('settings', 'Cài đặt cảnh báo'),
      sidebarB.goTo('settings', 'Cài đặt cảnh báo'),
    ]);

    const emailInputA = caregiverAPage
      .locator('main input[type="email"], main input[disabled]')
      .first();
    const emailInputB = caregiverBPage
      .locator('main input[type="email"], main input[disabled]')
      .first();

    await expect(caregiverAPage.locator('h2#caregiver-settings-title')).toBeVisible();
    await expect(caregiverBPage.locator('h2#caregiver-settings-title')).toBeVisible();

    const [textA, textB] = await Promise.all([
      caregiverAPage.locator('main').innerText(),
      caregiverBPage.locator('main').innerText(),
    ]);

    const envEmailA = process.env.E2E_CAREGIVER_A_EMAIL?.trim();
    const envEmailB = process.env.E2E_CAREGIVER_B_EMAIL?.trim();
    if (envEmailA && envEmailB) {
      expect(envEmailA).not.toBe(envEmailB);
      expect(textA).toContain(envEmailA);
      expect(textA).not.toContain(envEmailB);
      expect(textB).toContain(envEmailB);
      expect(textB).not.toContain(envEmailA);
    } else {
      await expect(emailInputA).toBeVisible();
      await expect(emailInputB).toBeVisible();
    }
  });

  test('E2E-C1-008: AiModulesSettings bật/tắt module, lưu bền vững qua lần tải lại trang và khôi phục trạng thái ban đầu trong finally', async ({
    caregiverAPage,
  }) => {
    const sidebar = new SidebarNav(caregiverAPage);
    const aiModules = new AiModulesPage(caregiverAPage);

    await sidebar.gotoDashboard();
    await sidebar.goTo('settings', 'Cài đặt cảnh báo');
    await aiModules.waitForReady();

    const originalState = await aiModules.isEnabled('m1Face');
    const toggledState = !originalState;

    try {
      await aiModules.setModule('m1Face', toggledState);
      await aiModules.saveAndWaitForResponse();

      await caregiverAPage.reload();
      await sidebar.waitForReady();
      await sidebar.goTo('settings', 'Cài đặt cảnh báo');
      await aiModules.waitForReady();

      await expect(aiModules.moduleSwitch('m1Face')).toHaveJSProperty('checked', toggledState);
    } finally {
      await aiModules.waitForReady().catch(async () => {
        await sidebar.gotoDashboard();
        await sidebar.goTo('settings', 'Cài đặt cảnh báo');
        await aiModules.waitForReady();
      });
      const currentState = await aiModules.isEnabled('m1Face');
      if (currentState !== originalState) {
        await aiModules.setModule('m1Face', originalState);
        await aiModules.saveAndWaitForResponse();
      }
    }
  });

  test('E2E-C1-009: Admin Console hiển thị mượt cả 6 màn hình mà không có trạng thái lỗi', async ({
    adminPage,
  }) => {
    const adminConsole = new AdminConsolePage(adminPage);
    await adminConsole.sidebar.gotoDashboard();
    await adminConsole.sidebar.expectRole('ADMIN');

    await adminConsole.verifyOverviewScreen();
    await adminConsole.verifyAccountsScreen();
    await adminConsole.verifyServicesScreen();
    await adminConsole.verifyResourcesScreen();
    await adminConsole.verifyAuditLogsScreen();
    await adminConsole.verifySettingsScreen();
  });
});
