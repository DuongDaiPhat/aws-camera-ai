import { expect, test } from '@playwright/test';
import { installApiMocks } from '../fixtures/api-mock.fixture';
import { seedMockSession, trackPageErrors } from '../fixtures/auth.fixture';
import { createCoreMockHandlers, createDefaultEvents } from '../fixtures/mocks/core.mocks';
import { DashboardPage } from '../pages/dashboard.page';
import { EventsPage } from '../pages/events.page';

test.describe('Events & alerts flows (mocked)', () => {
  test('displays events inbox with P1 fall and P0 fire alerts for CAREGIVER', async ({
    page,
    baseURL,
  }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await seedMockSession(page, baseURL!);
    await installApiMocks(
      page,
      createCoreMockHandlers({
        role: 'CAREGIVER',
        events: createDefaultEvents(),
      }),
    );

    const dashboard = new DashboardPage(page);
    const eventsPage = new EventsPage(page);
    await dashboard.goto();
    await eventsPage.openFromSidebar('Thông báo');

    await eventsPage.expectEventVisible('Camera phòng khách');
    await eventsPage.expectEventVisible('Camera nhà bếp');
    assertNoPageErrors();
  });

  test('renders empty state gracefully when there are no events', async ({ page, baseURL }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await seedMockSession(page, baseURL!);
    await installApiMocks(
      page,
      createCoreMockHandlers({
        role: 'CAREGIVER',
        events: [],
      }),
    );

    const dashboard = new DashboardPage(page);
    const eventsPage = new EventsPage(page);
    await dashboard.goto();
    await eventsPage.openFromSidebar('Thông báo');

    await expect(page.getByRole('heading', { level: 1, name: 'Thông báo' })).toBeVisible();
    assertNoPageErrors();
  });

  test('triggers emergency FireAttention overlay for active unacknowledged P0 fire event', async ({
    page,
    baseURL,
  }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await seedMockSession(page, baseURL!);
    const events = createDefaultEvents().map((evt) =>
      evt.id === 'evt-fire-01' ? { ...evt, status: 'NOTIFIED' as const } : evt,
    );
    await installApiMocks(page, createCoreMockHandlers({ role: 'CAREGIVER', events }));

    await page.goto('/');
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await expect(page.getByText('Camera nhà bếp').first()).toBeVisible();
    assertNoPageErrors();
  });
});
