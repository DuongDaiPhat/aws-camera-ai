import { expect, test } from '@playwright/test';
import { installApiMocks } from '../fixtures/api-mock.fixture';
import { MOCK_USERS, seedMockSession, trackPageErrors } from '../fixtures/auth.fixture';
import { createCoreMockHandlers } from '../fixtures/mocks/core.mocks';
import { DashboardPage } from '../pages/dashboard.page';

test.describe('Dashboard & RBAC navigation (mocked)', () => {
  test('ADMIN sees system administration navigation items', async ({ page, baseURL }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await seedMockSession(page, baseURL!);
    await installApiMocks(page, createCoreMockHandlers({ role: 'ADMIN' }));

    const dashboard = new DashboardPage(page);
    await dashboard.goto();

    await expect(dashboard.sidebar).toHaveAttribute('data-role', 'ADMIN');
    await expect(dashboard.sidebar).toContainText(MOCK_USERS.ADMIN.fullName);
    await expect(dashboard.navButton('admin-accounts')).toBeVisible();
    await expect(dashboard.navButton('admin-services')).toBeVisible();
    await expect(dashboard.navButton('admin-audit')).toBeVisible();
    await expect(dashboard.navButton('cameras')).toHaveCount(0);
    assertNoPageErrors();
  });

  test('CAREGIVER sees household monitoring navigation without admin routes', async ({
    page,
    baseURL,
  }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await seedMockSession(page, baseURL!);
    await installApiMocks(page, createCoreMockHandlers({ role: 'CAREGIVER' }));

    const dashboard = new DashboardPage(page);
    await dashboard.goto();

    await expect(dashboard.sidebar).toHaveAttribute('data-role', 'CAREGIVER');
    await expect(dashboard.sidebar).toContainText(MOCK_USERS.CAREGIVER.fullName);
    await expect(dashboard.navButton('cameras')).toBeVisible();
    await expect(dashboard.navButton('playback')).toBeVisible();
    await expect(dashboard.navButton('events')).toBeVisible();
    await expect(dashboard.navButton('family')).toBeVisible();
    await expect(dashboard.navButton('admin-accounts')).toHaveCount(0);
    assertNoPageErrors();
  });

  test('VIEWER sees restricted personal navigation only', async ({ page, baseURL }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await seedMockSession(page, baseURL!);
    await installApiMocks(page, createCoreMockHandlers({ role: 'VIEWER' }));

    const dashboard = new DashboardPage(page);
    await dashboard.goto();

    await expect(dashboard.sidebar).toHaveAttribute('data-role', 'VIEWER');
    await expect(dashboard.sidebar).toContainText(MOCK_USERS.VIEWER.fullName);
    await expect(dashboard.navButton('dashboard')).toBeVisible();
    await expect(dashboard.navButton('playback')).toBeVisible();
    await expect(dashboard.navButton('events')).toBeVisible();
    await expect(dashboard.navButton('settings')).toBeVisible();
    await expect(dashboard.navButton('known-faces')).toHaveCount(0);
    await expect(dashboard.navButton('zones')).toHaveCount(0);
    await expect(dashboard.navButton('admin-accounts')).toHaveCount(0);
    assertNoPageErrors();
  });
});
