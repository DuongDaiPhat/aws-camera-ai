import { expect, type Locator, type Page } from '@playwright/test';

export class LoginPage {
  readonly emailInput: Locator;
  readonly passwordInput: Locator;
  readonly togglePasswordButton: Locator;
  readonly submitButton: Locator;
  readonly errorAlert: Locator;
  readonly securityNote: Locator;

  constructor(private readonly page: Page) {
    this.emailInput = page.getByLabel('Email', { exact: true });
    this.passwordInput = page.getByLabel('Mật khẩu', { exact: true });
    this.togglePasswordButton = page.getByRole('button', {
      name: /^(Hiện|Ẩn) mật khẩu$/,
    });
    this.submitButton = page.getByRole('button', { name: 'Đăng nhập', exact: true });
    this.errorAlert = page.locator('#login-error');
    this.securityNote = page.getByText('Sai mật khẩu 5 lần liên tiếp sẽ khóa tài khoản 15 phút.');
  }

  async goto(): Promise<void> {
    await this.page.goto('/login');
    await expect(this.emailInput).toBeVisible();
    await expect(this.submitButton).toBeEnabled();
  }

  async fillCredentials(email: string, password: string): Promise<void> {
    await this.emailInput.fill(email);
    await this.passwordInput.fill(password);
  }

  async submit(): Promise<void> {
    await this.submitButton.click();
  }

  async login(email: string, password: string): Promise<void> {
    await this.fillCredentials(email, password);
    await this.submit();
  }

  async loginAndWaitForDashboard(email: string, password: string): Promise<void> {
    await this.login(email, password);
    await this.page.waitForURL((url) => url.pathname === '/', { timeout: 30_000 });
    await expect(
      this.page.locator('aside[aria-label="Thanh điều hướng"][data-drawer="false"]'),
    ).toBeVisible();
  }

  async expectError(pattern: string | RegExp): Promise<void> {
    await expect(this.errorAlert).toBeVisible();
    await expect(this.errorAlert).toContainText(pattern);
  }
}
