import { expect, test } from '@playwright/test';
import { DashboardPage } from '../pages/dashboard.page';
import { LoginPage } from '../pages/login.page';

const viewerEmail = process.env.E2E_VIEWER_EMAIL;
const viewerPassword = process.env.E2E_VIEWER_PASSWORD;

test.describe('Live stack RBAC check', () => {
  test.skip(
    !viewerEmail || !viewerPassword,
    'Set E2E_VIEWER_EMAIL and E2E_VIEWER_PASSWORD to run live RBAC test',
  );

  test('VIEWER cannot see admin or management navigation items', async ({ page }) => {
    const loginPage = new LoginPage(page);
    await loginPage.goto();
    await loginPage.submit(viewerEmail!, viewerPassword!);

    const dashboard = new DashboardPage(page);
    await expect(dashboard.sidebar).toBeVisible();
    await expect(dashboard.sidebar).toHaveAttribute('data-role', 'VIEWER');
    await expect(dashboard.navButton('admin-accounts')).toHaveCount(0);
    await expect(dashboard.navButton('known-faces')).toHaveCount(0);
  });
});
