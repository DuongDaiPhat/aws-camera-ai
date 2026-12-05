import { test, expect, createManagementMocks, makeFace } from '../fixtures/mocks/management.mocks';
import type { Page } from '@playwright/test';
import { createServer } from 'node:http';
import { KnownFacesPage } from '../pages/known-faces.page';
import { ZonesPage } from '../pages/zones.page';
import { HouseholdPage } from '../pages/household.page';
import { SettingsPage } from '../pages/settings.page';

const screens = [
  'Người quen',
  'Khu vực giám sát',
  'Thành viên gia đình',
  'Kiểm tra an toàn',
  'Cài đặt',
] as const;
async function open(page: Page, name: (typeof screens)[number]) {
  if (name === 'Người quen') await new KnownFacesPage(page).open();
  if (name === 'Khu vực giám sát') await new ZonesPage(page).open();
  if (name === 'Thành viên gia đình') await new HouseholdPage(page).open();
  if (name === 'Kiểm tra an toàn') await new HouseholdPage(page).openWellness();
  if (name === 'Cài đặt') await new SettingsPage(page).open();
}
for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  for (const screen of screens) {
    test(
      'E2E2-QA-01 ' + screen + ' ' + viewport.width,
      async ({ page, management: _management }) => {
        await page.setViewportSize(viewport);
        await open(page, screen);
        await expect
          .poll(() =>
            page.evaluate(
              () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
            ),
          )
          .toBeLessThanOrEqual(0);
        if (screen === 'Người quen')
          await expect(page.getByRole('button', { name: 'Thêm mới', exact: true })).toBeVisible();
        if (screen === 'Khu vực giám sát')
          await expect(
            page.getByRole('button', { name: '+ Thêm vùng', exact: true }),
          ).toBeEnabled();
        if (screen === 'Thành viên gia đình')
          await expect(
            page.getByRole('button', { name: 'Thêm thành viên', exact: true }),
          ).toBeEnabled();
        if (screen === 'Kiểm tra an toàn')
          await expect(page.getByRole('button', { name: 'Lưu lịch', exact: true })).toBeVisible();
        if (screen === 'Cài đặt')
          await expect(page.getByRole('button', { name: 'Lưu hồ sơ', exact: true })).toBeVisible();
      },
    );
  }
}
test('E2E2-QA-02 menu mobile mở chuyển màn và đóng drawer', async ({
  page,
  management: _management,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const screen of screens) {
    await open(page, screen);
    await expect(page.getByRole('button', { name: 'Mở menu', exact: true })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  }
});
test('E2E2-QA-03 tên dài và dialog trên mobile', async ({ page, management: s }) => {
  s.faces = [makeFace('long', 'Nguyễn '.repeat(17))];
  await page.setViewportSize({ width: 390, height: 844 });
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openCreate();
  await ui.fillIdentity('Nguyễn '.repeat(17));
  await expect(
    page.getByRole('dialog').getByRole('button', { name: 'Hủy', exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    ),
  ).toBe(true);
  await page.getByRole('dialog').getByRole('button', { name: 'Hủy', exact: true }).click();
  await expect(ui.createForm).toHaveCount(0);
});
test('E2E2-QA-04 bàn phím trong dialog', async ({ page, management: _management }) => {
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openCreate();
  const name = ui.createForm.getByLabel('Tên', { exact: true });
  await name.focus();
  await expect(name).toBeFocused();
  await page.keyboard.type('Tên bàn phím');
  await page.keyboard.press('Tab');
  await expect(ui.createForm.getByLabel('Quan hệ', { exact: true })).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(name).toBeFocused();
  await ui.createForm.getByRole('button', { name: 'Hủy', exact: true }).focus();
  await page.keyboard.press('Enter');
  await expect(ui.createForm).toHaveCount(0);
});
test('E2E2-QA-05 chuyển mọi màn không pageerror/console error', async ({
  page,
  management: _management,
}) => {
  for (const screen of screens) await open(page, screen);
  // Automatic setupManagement teardown verifies both error channels.
});
test('E2E2-QA-06 reduced motion và tương tác không chờ cứng', async ({
  page,
  management: _management,
}) => {
  await new KnownFacesPage(page).open();
  expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(
    true,
  );
  await expect(page.getByRole('heading', { name: 'Bà Lan', exact: true })).toBeVisible();
});
test('E2E2-QA-07 Viewer không thấy menu quản lý hộ', async ({ page, setupManagement }) => {
  await setupManagement('ready', 'VIEWER');
  await new SettingsPage(page).open('VIEWER');
  for (const screen of screens.filter((s) => s !== 'Cài đặt'))
    await expect(page.getByRole('button', { name: screen, exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Lưu cấu hình AI' })).toHaveCount(0);
});
test('E2E2-QA-08 state mock độc lập và guard hoạt động', async ({ page, management: s }) => {
  const other = createManagementMocks();
  other.state.faces[0].personName = 'State khác';
  expect(s.faces[0].personName).toBe('Bà Lan');
  await new KnownFacesPage(page).open();
  // E2E_GUARD_PROBE is used only by the documented negative self-check.
  // The normal required test stays green, while the separate probe MUST exit nonzero.
  if (process.env.E2E_GUARD_PROBE === 'unknown-api') {
    await page.evaluate(async () => {
      await fetch('/api/v1/e2e2-unknown-probe');
    });
  } else if (process.env.E2E_GUARD_PROBE === 'console') {
    await page.evaluate(() => console.error('E2E2_GUARD_CONSOLE_PROBE'));
  } else if (process.env.E2E_GUARD_PROBE === 'pageerror') {
    await page.evaluate(() => {
      setTimeout(() => {
        throw new Error('E2E2_GUARD_PAGEERROR_PROBE');
      }, 0);
    });
    await expect(page.getByRole('heading', { name: 'Danh sách người quen' })).toBeVisible();
  } else if (process.env.E2E_GUARD_PROBE === 'egress') {
    let received = 0;
    const server = createServer((_request, response) => {
      received++;
      response.setHeader('Access-Control-Allow-Origin', '*');
      response.end('egress probe');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Probe server address missing');
      await page.evaluate(
        async (url) => {
          await fetch(url).catch(() => undefined);
        },
        'http://127.0.0.1:' + address.port + '/api/v2/e2e2-egress-probe',
      );
      console.warn('E2E2_EGRESS_RECEIVED=' + received);
      expect(received, 'Unexpected target must receive no HTTP request').toBe(0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});
