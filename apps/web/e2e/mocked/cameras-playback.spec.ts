import { expect, test } from '@playwright/test';
import { installApiMocks } from '../fixtures/api-mock.fixture';
import { seedMockSession, trackPageErrors } from '../fixtures/auth.fixture';
import { createCoreMockHandlers } from '../fixtures/mocks/core.mocks';
import { CamerasPage } from '../pages/cameras.page';
import { DashboardPage } from '../pages/dashboard.page';

test.describe('Cameras & playback views (mocked)', () => {
  test('CAREGIVER can navigate to Cameras and see configured cameras', async ({
    page,
    baseURL,
  }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await seedMockSession(page, baseURL!);
    await installApiMocks(page, createCoreMockHandlers({ role: 'CAREGIVER' }));

    const dashboard = new DashboardPage(page);
    const camerasPage = new CamerasPage(page);
    await dashboard.goto();
    await camerasPage.openCameras();

    await camerasPage.expectCameraVisible('Camera phòng khách');
    await camerasPage.expectCameraVisible('Camera nhà bếp');
    assertNoPageErrors();
  });

  test('CAREGIVER can open Playback view without runtime errors', async ({ page, baseURL }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await seedMockSession(page, baseURL!);
    await installApiMocks(page, createCoreMockHandlers({ role: 'CAREGIVER' }));

    const dashboard = new DashboardPage(page);
    const camerasPage = new CamerasPage(page);
    await dashboard.goto();
    await camerasPage.openPlayback('Xem lại thời gian');

    await expect(page.getByRole('heading', { level: 1, name: 'Xem lại thời gian' })).toBeVisible();
    assertNoPageErrors();
  });
});
