import { expect, test } from '@playwright/test';
import { installApiMocks } from '../fixtures/api-mock.fixture';
import { MOCK_USERS, trackPageErrors } from '../fixtures/auth.fixture';
import { createCoreMockHandlers } from '../fixtures/mocks/core.mocks';
import { LoginPage } from '../pages/login.page';

test.describe('Authentication flows (mocked)', () => {
  test('redirects unauthenticated users from / to /login', async ({ page }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await installApiMocks(page, createCoreMockHandlers({ authProvider: 'jwt' }));

    await page.goto('/');
    await expect(page).toHaveURL(/\/login$/);
    await expect(page.getByLabel('Email', { exact: true })).toBeVisible();
    assertNoPageErrors();
  });

  test('signs in with JWT provider and lands on dashboard', async ({ page }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await installApiMocks(page, createCoreMockHandlers({ authProvider: 'jwt', role: 'CAREGIVER' }));

    const loginPage = new LoginPage(page);
    await loginPage.goto();
    await loginPage.submit(MOCK_USERS.CAREGIVER.email, 'ArgusAI@2026!');

    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('complementary', { name: 'Thanh điều hướng' })).toHaveAttribute(
      'data-role',
      'CAREGIVER',
    );
    assertNoPageErrors();
  });

  test('signs in inline with Cognito provider without Hosted UI redirect', async ({ page }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await installApiMocks(
      page,
      createCoreMockHandlers({ authProvider: 'cognito', role: 'CAREGIVER' }),
    );

    const loginPage = new LoginPage(page);
    await loginPage.goto();
    await loginPage.submit(MOCK_USERS.CAREGIVER.email, 'ArgusAI@2026!');

    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('complementary', { name: 'Thanh điều hướng' })).toHaveAttribute(
      'data-role',
      'CAREGIVER',
    );
    assertNoPageErrors();
  });

  test('shows localized error message on 401 invalid credentials', async ({ page }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await installApiMocks(
      page,
      createCoreMockHandlers({ authProvider: 'cognito', loginStatus: 401 }),
    );

    const loginPage = new LoginPage(page);
    await loginPage.goto();
    await loginPage.submit('wrong@camerai.local', 'WrongPass@2026!');

    await expect(loginPage.errorAlert).toBeVisible();
    await expect(loginPage.errorAlert).toContainText('Email hoặc mật khẩu không đúng');
    await expect(page).toHaveURL(/\/login$/);
    assertNoPageErrors();
  });

  test('shows locked account message on 423 response', async ({ page }) => {
    const assertNoPageErrors = trackPageErrors(page);
    await installApiMocks(
      page,
      createCoreMockHandlers({ authProvider: 'cognito', loginStatus: 423 }),
    );

    const loginPage = new LoginPage(page);
    await loginPage.goto();
    await loginPage.submit('locked@camerai.local', 'WrongPass@2026!');

    await expect(loginPage.errorAlert).toBeVisible();
    await expect(loginPage.errorAlert).toContainText('Tài khoản tạm khóa trong 15 phút');
    assertNoPageErrors();
  });
});
