import { expect, test } from '@playwright/test';
import { trackPageErrors } from '../fixtures/auth.fixture';
import { LoginPage } from '../pages/login.page';

const liveEmail = process.env.E2E_ADMIN_EMAIL;
const livePassword = process.env.E2E_ADMIN_PASSWORD;

test.describe('Live stack auth smoke', () => {
  test.skip(!liveEmail || !livePassword, 'Set E2E_ADMIN_EMAIL and E2E_ADMIN_PASSWORD to run live');

  test('redirects unauthenticated user, signs in, and preserves session across reload', async ({
    page,
  }) => {
    const assertNoPageErrors = trackPageErrors(page);

    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);

    const loginPage = new LoginPage(page);
    await loginPage.submit(liveEmail!, livePassword!);

    await expect(page).toHaveURL(/\/$/);
    await page.reload();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('complementary', { name: 'Thanh điều hướng' })).toBeVisible();
    assertNoPageErrors();
  });
});
