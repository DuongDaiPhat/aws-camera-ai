import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  test as base,
  expect,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import { LoginPage, SidebarNav } from '../pages';

export type AuthRole = 'admin' | 'caregiver-a' | 'caregiver-b' | 'viewer';

export const AUTH_DIR = path.resolve(__dirname, '../../playwright/.auth');

export function authStatePath(role: AuthRole): string {
  return path.join(AUTH_DIR, `${role}.json`);
}

export function sessionSnapshotPath(role: AuthRole): string {
  return path.join(AUTH_DIR, `${role}.session.json`);
}

/**
 * Hydrates `window.sessionStorage` from the snapshot saved by `auth.setup.ts`.
 *
 * Playwright's native `storageState` persists cookies and `localStorage`,
 * whereas `@cam/web` stores `camerai_access_token` and `oidc.user:*` in
 * `window.sessionStorage`. We guard hydration with a per-tab sentinel so
 * reloads keep the live session and logout tests are never re-hydrated.
 */
export async function hydrateRoleSession(context: BrowserContext, role: AuthRole): Promise<void> {
  const snapshotFile = sessionSnapshotPath(role);
  if (!existsSync(snapshotFile)) return;

  const entries = JSON.parse(readFileSync(snapshotFile, 'utf8')) as Array<[string, string]>;
  await context.addInitScript((savedEntries: Array<[string, string]>) => {
    const sentinel = '__pw_session_hydrated__';
    if (window.sessionStorage.getItem(sentinel)) return;
    for (const [key, value] of savedEntries) {
      window.sessionStorage.setItem(key, value);
    }
    window.sessionStorage.setItem(sentinel, '1');
  }, entries);
}

export async function createRoleContext(browser: Browser, role: AuthRole): Promise<BrowserContext> {
  const stateFile = authStatePath(role);
  if (!existsSync(stateFile)) {
    throw new Error(
      `Missing Playwright auth state "${stateFile}". Run "pnpm --filter @cam/web test:e2e:setup" first with E2E_* env vars.`,
    );
  }
  const context = await browser.newContext({ storageState: stateFile });
  await hydrateRoleSession(context, role);
  return context;
}

export function qaName(
  prefix: '[QA-DA]' | '[QA-NHAN]' | '[QA-PHAT]' | '[QA-LONG]' | '[QA-SY]',
  label: string,
): string {
  const stamp = Date.now().toString(36).slice(-5);
  return `${prefix} ${label} ${stamp}`;
}

export interface AuthFixtures {
  loginPage: LoginPage;
  sidebarNav: SidebarNav;
  adminPage: Page;
  caregiverAPage: Page;
  caregiverBPage: Page;
  viewerPage: Page;
}

async function openAuthenticatedPage(
  browser: Browser,
  role: AuthRole,
  use: (page: Page) => Promise<void>,
): Promise<void> {
  const context = await createRoleContext(browser, role);
  const page = await context.newPage();
  try {
    await use(page);
  } finally {
    await context.close();
  }
}

export const test = base.extend<AuthFixtures>({
  loginPage: async ({ page }, use) => {
    await use(new LoginPage(page));
  },
  sidebarNav: async ({ page }, use) => {
    await use(new SidebarNav(page));
  },
  adminPage: async ({ browser }, use) => {
    await openAuthenticatedPage(browser, 'admin', use);
  },
  caregiverAPage: async ({ browser }, use) => {
    await openAuthenticatedPage(browser, 'caregiver-a', use);
  },
  caregiverBPage: async ({ browser }, use) => {
    await openAuthenticatedPage(browser, 'caregiver-b', use);
  },
  viewerPage: async ({ browser }, use) => {
    await openAuthenticatedPage(browser, 'viewer', use);
  },
});

export { expect };
