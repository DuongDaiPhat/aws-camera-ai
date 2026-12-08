import { mkdirSync, writeFileSync } from 'node:fs';
import { test as setup } from '@playwright/test';
import {
  AUTH_DIR,
  authStatePath,
  sessionSnapshotPath,
  type AuthRole,
} from './fixtures/auth.fixture';
import { LoginPage, SidebarNav } from './pages';

interface RoleAccountConfig {
  role: AuthRole;
  expectedAppRole: 'ADMIN' | 'CAREGIVER' | 'VIEWER';
  emailEnv: string;
  passwordEnv: string;
}

const ROLE_ACCOUNTS: readonly RoleAccountConfig[] = [
  {
    role: 'admin',
    expectedAppRole: 'ADMIN',
    emailEnv: 'E2E_ADMIN_EMAIL',
    passwordEnv: 'E2E_ADMIN_PASSWORD',
  },
  {
    role: 'caregiver-a',
    expectedAppRole: 'CAREGIVER',
    emailEnv: 'E2E_CAREGIVER_A_EMAIL',
    passwordEnv: 'E2E_CAREGIVER_A_PASSWORD',
  },
  {
    role: 'caregiver-b',
    expectedAppRole: 'CAREGIVER',
    emailEnv: 'E2E_CAREGIVER_B_EMAIL',
    passwordEnv: 'E2E_CAREGIVER_B_PASSWORD',
  },
  {
    role: 'viewer',
    expectedAppRole: 'VIEWER',
    emailEnv: 'E2E_VIEWER_EMAIL',
    passwordEnv: 'E2E_VIEWER_PASSWORD',
  },
];

setup.describe('Authenticate Staging roles', () => {
  for (const account of ROLE_ACCOUNTS) {
    setup(`authenticate as ${account.role}`, async ({ page }) => {
      const email = process.env[account.emailEnv]?.trim();
      const password = process.env[account.passwordEnv];

      if (!email || !password) {
        if (process.env.E2E_ALLOW_PARTIAL_AUTH === '1') {
          setup.skip(
            true,
            `Skipped ${account.role}: missing ${account.emailEnv} / ${account.passwordEnv}`,
          );
          return;
        }
        throw new Error(
          `Missing credentials for "${account.role}". Set ${account.emailEnv} and ${account.passwordEnv} in your shell (never commit secrets).`,
        );
      }

      mkdirSync(AUTH_DIR, { recursive: true });

      const loginPage = new LoginPage(page);
      const sidebar = new SidebarNav(page);

      await loginPage.goto();
      await loginPage.loginAndWaitForDashboard(email, password);
      await sidebar.waitForReady();
      await sidebar.expectRole(account.expectedAppRole);

      await page.context().storageState({ path: authStatePath(account.role) });

      const sessionEntries = await page.evaluate(() =>
        Object.keys(window.sessionStorage).map((key): [string, string] => [
          key,
          window.sessionStorage.getItem(key) ?? '',
        ]),
      );
      writeFileSync(
        sessionSnapshotPath(account.role),
        JSON.stringify(sessionEntries, null, 2),
        'utf8',
      );
    });
  }
});
