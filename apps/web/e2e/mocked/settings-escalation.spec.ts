import type { Page } from '@playwright/test';
import {
  test,
  expect,
  NOW,
  deferRequest,
  type ManagementState,
} from '../fixtures/mocks/management.mocks';
import { SettingsPage } from '../pages/settings.page';
import { HouseholdPage } from '../pages/household.page';
const writes = (s: ManagementState, path: string) =>
  s.requests.filter((r) => r.path === path && r.method !== 'GET');
const fall = 'FALL_DETECTED';
const qr = (page: Page) =>
  page.getByRole('region', { name: /Quét QR|Gắn nhóm Telegram gia đình \(làm/ });

for (const kind of ['personal', 'group'] as const) {
  test('E2E2-TG-01 QR ' + kind, async ({ page, management: s }) => {
    const ui = new SettingsPage(page);
    await ui.open();
    await ui.openTelegram(kind);
    await expect(qr(page).getByRole('link', { name: 'Mở Telegram ngay' })).toHaveAttribute(
      'href',
      /^https:\/\/t.me\/fixture_bot/,
    );
    await expect(qr(page).getByRole('link')).toHaveAttribute('target', '_blank');
    await expect(qr(page).getByRole('link')).toHaveAttribute('rel', 'noreferrer');
    await expect(qr(page).locator('svg[width="184"][height="184"]')).toHaveCount(1);
    expect(
      writes(s, kind === 'personal' ? '/auth/telegram/link' : '/household/telegram/group-link'),
    ).toHaveLength(1);
  });
}
for (const kind of ['personal', 'group'] as const) {
  test('E2E2-TG-02 thiếu deepLink ' + kind, async ({ page, management: s }) => {
    s.deepLink = false;
    const ui = new SettingsPage(page);
    await ui.open();
    await ui.openTelegram(kind);
    await expect(qr(page).getByRole('link')).toHaveCount(0);
    await expect(qr(page).locator('svg[width="184"][height="184"]')).toHaveCount(0);
    await expect(qr(page).locator('code')).toContainText(
      kind === 'personal' ? '/start join_' : '/start grp_',
    );
  });
}
test('E2E2-TG-03 QR hết hạn theo clock', async ({ page, management: s }) => {
  s.qrNowMs = Date.parse(NOW);
  await page.clock.install({ time: new Date(NOW) });
  const ui = new SettingsPage(page);
  await ui.open();
  await ui.openTelegram('personal');
  await expect(qr(page).getByRole('link')).toBeVisible();
  await page.clock.fastForward(61_000);
  await expect(qr(page).getByText('Đã hết hạn', { exact: true })).toBeVisible();
  await expect(qr(page).getByRole('link')).toHaveCount(0);
  await expect(qr(page).locator('svg[width="184"][height="184"]')).toHaveCount(0);
  await expect(qr(page).locator('code')).toHaveCount(0);
});
test('E2E2-TG-04 tạo mã mới thay mã hết hạn', async ({ page, management: s }) => {
  s.qrNowMs = Date.parse(NOW);
  await page.clock.install({ time: new Date(NOW) });
  const ui = new SettingsPage(page);
  await ui.open();
  await ui.openTelegram('personal');
  const first = await qr(page).getByRole('link').getAttribute('href');
  await page.clock.fastForward(61_000);
  s.qrNowMs! += 61_000;
  await ui.refreshTelegramCode();
  await expect(qr(page).getByRole('link')).toBeVisible();
  await expect(qr(page).locator('svg[width="184"][height="184"]')).toHaveCount(1);
  expect(await qr(page).getByRole('link').getAttribute('href')).not.toBe(first);
  expect(writes(s, '/auth/telegram/link')).toHaveLength(2);
});
for (const kind of ['personal', 'group'] as const) {
  test('E2E2-TG-05 polling liên kết ' + kind, async ({ page, management: s }) => {
    s.qrNowMs = Date.parse(NOW);
    await page.clock.install({ time: new Date(NOW) });
    const ui = new SettingsPage(page);
    await ui.open();
    await ui.openTelegram(kind);
    await expect(qr(page)).toBeVisible();
    if (kind === 'personal') s.account.telegramLinked = true;
    else Object.assign(s.telegramGroup, { linked: true, groupTitle: 'Nhóm E2E', linkedAt: NOW });
    await page.clock.fastForward(3_100);
    await expect(qr(page)).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: /thành công/ })).toBeVisible();
  });
}
test('E2E2-TG-06 đóng panel ngừng polling', async ({ page, management: s }) => {
  s.qrNowMs = Date.parse(NOW);
  await page.clock.install({ time: new Date(NOW) });
  const ui = new SettingsPage(page);
  await ui.open();
  await ui.openTelegram('personal');
  await qr(page).getByRole('button', { name: 'Đóng', exact: true }).click();
  const count = s.requests.filter((r) => r.path === '/account').length;
  await page.clock.fastForward(6_000);
  await expect(qr(page)).toHaveCount(0);
  expect(s.requests.filter((r) => r.path === '/account')).toHaveLength(count);
});
test('E2E2-TG-07 tạo mã bị từ chối không hiện QR', async ({ page, management: s }) => {
  s.failures['POST /auth/telegram/link'] = { status: 403, message: 'Không được tạo mã' };
  const ui = new SettingsPage(page);
  await ui.open();
  await ui.openTelegram('personal');
  await expect(page.getByRole('alert').filter({ hasText: 'Không được tạo mã' })).toBeVisible();
  await expect(qr(page)).toHaveCount(0);
});
test('E2E2-TG-08 hủy liên kết nhóm', async ({ page, management: s }) => {
  Object.assign(s.telegramGroup, { linked: true, groupTitle: 'Nhóm E2E', linkedAt: NOW });
  await new SettingsPage(page).open();
  await page.getByRole('button', { name: 'Hủy gắn nhóm' }).click();
  await expect(page.getByRole('button', { name: 'Gắn nhóm gia đình', exact: true })).toBeVisible();
  expect(writes(s, '/household/telegram/group-link')[0].method).toBe('DELETE');
});
test('E2E2-TG-09 QR đúng thành viên', async ({ page, management: s }) => {
  s.household.members[1].telegramLinked = false;
  const ui = new HouseholdPage(page);
  await ui.open();
  const member = s.household.members[1];
  await ui.region
    .getByRole('article')
    .filter({ hasText: member.email })
    .getByRole('button', { name: 'QR Telegram' })
    .click();
  await expect(
    page.getByRole('region', { name: 'QR kết nối Telegram — ' + member.fullName }),
  ).toBeVisible();
  expect(writes(s, '/household/telegram/members/' + member.id + '/link')).toHaveLength(1);
});
test('E2E2-TG-10 request QR chậm chặn bấm trùng', async ({ page, management: s }) => {
  const gate = deferRequest();
  s.gates['POST /auth/telegram/link'] = gate.promise;
  const ui = new SettingsPage(page);
  try {
    await ui.open();
    await ui.openTelegram('personal');
    await expect(
      page.getByRole('button', { name: 'Tạo mã QR liên kết', exact: true }),
    ).toBeDisabled();
  } finally {
    gate.release();
  }
  await expect(qr(page)).toBeVisible();
  expect(writes(s, '/auth/telegram/link')).toHaveLength(1);
});

test('E2E2-ST-01 lưu hồ sơ và chặn số sai', async ({ page, management: s }) => {
  await new SettingsPage(page).open();
  const form = page.getByRole('form', { name: 'Hồ sơ chủ hộ' });
  await form.getByLabel('Họ tên').fill('Chủ hộ sửa');
  await form.getByLabel('Điện thoại', { exact: true }).fill('abc');
  await form.getByRole('button', { name: 'Lưu hồ sơ' }).click();
  expect(writes(s, '/account/profile')).toHaveLength(0);
  await form.getByLabel('Điện thoại', { exact: true }).fill('0901234567');
  await form.getByRole('button', { name: 'Lưu hồ sơ' }).click();
  await expect(form.getByLabel('Điện thoại', { exact: true })).toHaveValue('+84901234567');
  expect(writes(s, '/account/profile')[0].body).toEqual({
    fullName: 'Chủ hộ sửa',
    phone: '0901234567',
  });
});
for (const provider of ['jwt', 'cognito'] as const) {
  test('E2E2-ST-02 mật khẩu provider ' + provider, async ({ page, management: s }) => {
    s.account.authProvider = provider;
    await new SettingsPage(page).open();
    const form = page.getByRole('form', { name: 'Đổi mật khẩu' });
    if (provider === 'cognito') {
      await expect(form.getByLabel('Mật khẩu hiện tại')).toHaveCount(0);
      return;
    }
    s.failures['POST /account/password'] = {
      status: 400,
      message: 'Mật khẩu cũ không đúng',
      once: true,
    };
    await form.getByLabel('Mật khẩu hiện tại').fill('wrong-test-password');
    await form.getByLabel('Mật khẩu mới').fill('new-test-password');
    await form.getByRole('button', { name: 'Đổi mật khẩu', exact: true }).click();
    await expect(
      page.getByRole('alert').filter({ hasText: 'Mật khẩu cũ không đúng' }),
    ).toBeVisible();
    await form.getByLabel('Mật khẩu hiện tại').fill('current-test-password');
    await form.getByRole('button', { name: 'Đổi mật khẩu', exact: true }).click();
    await expect(form.getByLabel('Mật khẩu hiện tại')).toHaveValue('');
    expect(writes(s, '/account/password').at(-1)?.body).toEqual({
      currentPassword: 'current-test-password',
      newPassword: 'new-test-password',
    });
  });
}
test('E2E2-ST-03 tùy chọn chủ hộ lưu qua API và reload', async ({ page, management: s }) => {
  const ui = new SettingsPage(page);
  await ui.open();
  await page.getByLabel('Âm báo khi có cảnh báo mới', { exact: true }).click();
  await expect.poll(() => writes(s, '/account/preferences').length).toBe(1);
  expect(writes(s, '/account/preferences')[0].body).toEqual({
    inAppAlerts: true,
    soundAlerts: false,
    telegramAlerts: true,
  });
  await page.reload();
  await ui.open();
  await expect(page.getByLabel('Âm báo khi có cảnh báo mới', { exact: true })).not.toBeChecked();
});
test('E2E2-ST-04 Viewer tùy chọn riêng qua localStorage', async ({ page, setupManagement }) => {
  const s = await setupManagement('ready', 'VIEWER');
  const ui = new SettingsPage(page);
  await ui.open('VIEWER');
  await page.getByLabel('Âm báo khi có yêu cầu xác nhận mới').uncheck();
  await page.getByLabel('Hiển thị thông báo thông thường trong ứng dụng').uncheck();
  await page.getByLabel('Chế độ hiển thị gọn (Compact)').check();
  await page.reload();
  await ui.open('VIEWER');
  await expect(page.getByLabel('Âm báo khi có yêu cầu xác nhận mới')).not.toBeChecked();
  await expect(page.getByLabel('Hiển thị thông báo thông thường trong ứng dụng')).not.toBeChecked();
  await expect(page.getByLabel('Chế độ hiển thị gọn (Compact)')).toBeChecked();
  expect(writes(s, '/account/preferences')).toHaveLength(0);
  expect(
    await page.evaluate(
      (id) => JSON.parse(localStorage.getItem('camerai_viewer_prefs_' + id)!),
      s.user.id,
    ),
  ).toEqual({ inAppAlerts: false, soundAlerts: false, compactView: true });
});
for (const storageError of ['invalid-json', 'quota'] as const) {
  test('E2E2-ST-05 localStorage ' + storageError, async ({ page, setupManagement }) => {
    const s = await setupManagement('ready', 'VIEWER');
    await page.addInitScript(
      ({ id, mode }) => {
        localStorage.setItem(
          'camerai_viewer_prefs_other-user',
          JSON.stringify({ soundAlerts: false }),
        );
        if (mode === 'invalid-json')
          localStorage.setItem('camerai_viewer_prefs_' + id, '{bad json');
        else {
          const original = Storage.prototype.setItem;
          Storage.prototype.setItem = function (key, value) {
            if (key.startsWith('camerai_viewer_prefs_'))
              throw new DOMException('Test quota', 'QuotaExceededError');
            return original.call(this, key, value);
          };
        }
      },
      { id: s.user.id, mode: storageError },
    );
    await new SettingsPage(page).open('VIEWER');
    await expect(page.getByLabel('Âm báo khi có yêu cầu xác nhận mới')).toBeChecked();
    if (storageError === 'quota') {
      await page.getByLabel('Âm báo khi có yêu cầu xác nhận mới').uncheck();
      await expect(
        page.getByRole('status').filter({ hasText: 'Không thể lưu vào trình duyệt.' }),
      ).toBeVisible();
    }
  });
}
test('E2E2-ST-06 chuẩn hóa và xóa điện thoại đồng bộ hồ sơ', async ({ page, management: s }) => {
  await new SettingsPage(page).open();
  const input = page.getByLabel('Số điện thoại nhận cảnh báo', { exact: true });
  await input.fill('0901234567');
  await page.getByRole('button', { name: 'Lưu cài đặt điện thoại' }).click();
  await expect(input).toHaveValue('+84901234567');
  await expect(
    page.getByRole('form', { name: 'Hồ sơ chủ hộ' }).getByLabel('Điện thoại', { exact: true }),
  ).toHaveValue('+84901234567');
  await input.fill('');
  await page.getByRole('button', { name: 'Lưu cài đặt điện thoại' }).click();
  await expect(input).toHaveValue('');
  expect(writes(s, '/account/alert-delivery/phone').at(-1)?.body.phone).toBeNull();
  await expect(
    page.getByRole('form', { name: 'Hồ sơ chủ hộ' }).getByLabel('Điện thoại', { exact: true }),
  ).toHaveValue('');
});
test('E2E2-ST-07 capability cuộc gọi SMS tắt vẫn lưu liên hệ', async ({ page, management: s }) => {
  await new SettingsPage(page).open();
  await expect(page.getByLabel('Nhận cuộc gọi cảnh báo')).toBeDisabled();
  await expect(page.getByLabel('Nhận SMS cảnh báo')).toBeDisabled();
  await expect(
    page.getByText('Cuộc gọi và SMS chưa được cấu hình ở môi trường này.'),
  ).toBeVisible();
  await expect(page.getByLabel('Số điện thoại nhận cảnh báo', { exact: true })).toBeEnabled();
  expect(writes(s, '/account/alert-delivery/phone/verify')).toHaveLength(0);
});
test('E2E2-ST-08 email OFF PENDING VERIFIED và tắt', async ({ page, management: s }) => {
  s.qrNowMs = Date.parse(NOW);
  await page.clock.install({ time: new Date(NOW) });
  await new SettingsPage(page).open();
  await page.getByLabel('Nhận email cảnh báo', { exact: true }).check();
  await page.getByRole('button', { name: 'Lưu cài đặt email' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Chờ xác nhận qua thư' })).toBeVisible();
  s.email.status = 'VERIFIED';
  await page.clock.fastForward(10_100);
  await expect(page.getByRole('status').filter({ hasText: 'Đã bật email cho' })).toBeVisible();
  await page.getByLabel('Nhận email cảnh báo', { exact: true }).uncheck();
  await page.getByRole('button', { name: 'Lưu cài đặt email' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: 'Đã tắt cảnh báo qua email' }).first(),
  ).toBeVisible();
  expect(s.email.status).toBe('OFF');
});
test('E2E2-ST-09 thay email A giữ A đến khi B xác nhận', async ({ page, management: s }) => {
  Object.assign(s.email, { enabled: true, status: 'VERIFIED', email: 'a@example.test' });
  await new SettingsPage(page).open();
  await page.getByLabel('Email nhận cảnh báo', { exact: true }).fill('b@example.test');
  await page.getByRole('button', { name: 'Lưu cài đặt email' }).click();
  await expect(
    page.getByRole('status').filter({ hasText: /Đang chờ xác nhận đổi sang b@example.test/ }),
  ).toBeVisible();
  expect(s.email.email).toBe('a@example.test');
});
test('E2E2-ST-10 email sai, API lỗi và không lưu giả', async ({ page, management: s }) => {
  await new SettingsPage(page).open();
  await page.getByLabel('Email nhận cảnh báo', { exact: true }).fill('not-email');
  await page.getByRole('button', { name: 'Lưu cài đặt email' }).click();
  expect(writes(s, '/account/alert-delivery/email')).toHaveLength(0);
  s.failures['PUT /account/alert-delivery/email'] = { status: 503, message: 'SNS chưa sẵn sàng' };
  await page.getByLabel('Email nhận cảnh báo', { exact: true }).fill('test@example.test');
  await page.getByRole('button', { name: 'Lưu cài đặt email' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'SNS chưa sẵn sàng' })).toBeVisible();
  expect(s.email.enabled).toBe(false);
});
for (const [code, key] of [
  ['M1', 'm1Face'],
  ['M2a', 'm2aFall'],
  ['M3', 'm3Fire'],
  ['M4', 'm4Zone'],
  ['M5', 'm5Wellness'],
] as const) {
  test('E2E2-ST-11 bật tắt riêng ' + code, async ({ page, management: s }) => {
    const ui = new SettingsPage(page);
    await ui.open();
    await ui.setAiModule(code, false);
    await page.getByRole('button', { name: 'Lưu cấu hình AI' }).click();
    await expect(page.getByRole('button', { name: 'Lưu cấu hình AI' })).toBeDisabled();
    expect(writes(s, '/household/ai-modules')[0].body).toEqual({
      m1Face: true,
      m2aFall: true,
      m3Fire: true,
      m4Zone: true,
      m5Wellness: true,
      [key]: false,
    });
    await page.reload();
    await ui.open();
    await expect(
      page.getByRole('switch', { name: new RegExp('\\(' + code + '\\)$') }),
    ).not.toBeChecked();
  });
}
test('E2E2-ST-11 lưu AI lỗi giữ bản chưa lưu', async ({ page, management: s }) => {
  s.failures['PUT /household/ai-modules'] = { status: 503, message: 'AI chưa lưu được' };
  const ui = new SettingsPage(page);
  await ui.open();
  await ui.setAiModule('M1', false);
  await page.getByRole('button', { name: 'Lưu cấu hình AI' }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'AI chưa lưu được' })).toBeVisible();
  expect(s.aiModules.m1Face).toBe(true);
});
test('E2E2-ST-12 Viewer không có cấu hình hộ', async ({ page, setupManagement }) => {
  await setupManagement('ready', 'VIEWER');
  await new SettingsPage(page).open('VIEWER');
  await expect(page.getByRole('heading', { name: 'Hồ sơ & Tài khoản' })).toBeVisible();
  await expect(page.getByRole('switch')).toHaveCount(0);
  await expect(page.getByLabel('Thời gian lưu (ngày)')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Lưu thay đổi' })).toHaveCount(0);
});
for (const [label, key, value, valid] of [
  ['Thời gian lưu (ngày)', 'retentionDays', 0, false],
  ['Thời gian lưu (ngày)', 'retentionDays', 1, true],
  ['Thời gian lưu (ngày)', 'retentionDays', 90, true],
  ['Thời gian lưu (ngày)', 'retentionDays', 91, false],
  ['Ngưỡng theo dõi (GB)', 'storageQuotaGb', 0, false],
  ['Ngưỡng theo dõi (GB)', 'storageQuotaGb', 1, true],
  ['Ngưỡng theo dõi (GB)', 'storageQuotaGb', 100000, true],
  ['Ngưỡng theo dõi (GB)', 'storageQuotaGb', 100001, false],
] as const) {
  test('E2E2-ST-13 ' + key + '=' + value, async ({ page, management: s }) => {
    await new SettingsPage(page).open();
    await page.getByLabel(label, { exact: true }).fill(String(value));
    await page.getByRole('button', { name: 'Lưu cấu hình lưu trữ' }).click();
    if (valid) {
      await expect.poll(() => writes(s, '/household/settings').length).toBe(1);
      expect(writes(s, '/household/settings')[0].body[key]).toBe(value);
      await expect(page.getByRole('status').filter({ hasText: /Đã lưu và gửi/ })).toBeVisible();
    } else {
      expect(writes(s, '/household/settings')).toHaveLength(0);
    }
  });
}
test('E2E2-ST-14 lỗi account không giả hồ sơ đã tải', async ({ page, management: s }) => {
  s.failures['GET /account'] = { status: 503, message: 'Hồ sơ tạm ngừng' };
  const ui = new SettingsPage(page);
  await ui.open();
  await expect(page.getByRole('alert').filter({ hasText: 'Hồ sơ tạm ngừng' })).toBeVisible();
  await expect(page.getByRole('form', { name: 'Hồ sơ chủ hộ' })).toHaveCount(0);
  delete s.failures['GET /account'];
  await page.reload();
  await ui.open();
  await expect(page.getByRole('form', { name: 'Hồ sơ chủ hộ' })).toBeVisible();
});

test('E2E2-ES-01 rule hộ ẩn PERSON_DETECTED', async ({ page, management: s }) => {
  await new SettingsPage(page).open();
  await expect(page.locator('[aria-labelledby="rule-title-PERSON_DETECTED"]')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Té ngã', exact: true })).toBeVisible();
  expect(s.requests.some((r) => r.path === '/escalation-rules')).toBe(false);
});
test('E2E2-ES-02 lưu ngưỡng gửi đúng version', async ({ page, management: s }) => {
  const ui = new SettingsPage(page);
  await ui.open();
  await ui.openRule(fall);
  await ui.rule(fall).getByLabel(/T_low/).fill('0.5');
  await ui.saveRule(fall);
  await expect(ui.rule(fall).getByRole('status')).toContainText('v2');
  expect(writes(s, '/household/escalation-rules/' + fall)[0].body).toMatchObject({
    tLow: 0.5,
    tHigh: 0.8,
    expectedVersion: 1,
    tWaitSeconds: 60,
  });
});
for (const [low, high, valid] of [
  ['', '0.8', false],
  ['-0.1', '0.8', false],
  ['0.3', '1.1', false],
  ['0.9', '0.8', false],
  ['0.8', '0.8', true],
] as const) {
  test('E2E2-ES-03 ngưỡng ' + low + '/' + high, async ({ page, management: s }) => {
    const ui = new SettingsPage(page);
    await ui.open();
    await ui.openRule(fall);
    await ui.rule(fall).getByLabel(/T_low/).fill(low);
    await ui
      .rule(fall)
      .getByLabel(/Ngưỡng tin cậy cao/)
      .fill(high);
    if (!valid)
      await expect(ui.rule(fall).getByRole('button', { name: 'Lưu thay đổi' })).toBeDisabled();
    else {
      await ui.saveRule(fall);
      await expect(ui.rule(fall).getByRole('status')).toContainText('v2');
    }
    expect(writes(s, '/household/escalation-rules/' + fall)).toHaveLength(valid ? 1 : 0);
  });
}
for (const [value, valid] of [
  ['0', false],
  ['1', true],
  ['3600', true],
  ['3601', false],
  ['1.5', false],
  ['', false],
] as const) {
  test('E2E2-ES-04 thời gian chờ ' + JSON.stringify(value), async ({ page, management: s }) => {
    const ui = new SettingsPage(page);
    await ui.open();
    await ui.openRule(fall);
    await ui
      .rule(fall)
      .getByLabel(/Nhánh khẩn cấp/)
      .fill('0');
    await ui.rule(fall).getByLabel('Thời gian cơ sở (T_wait)', { exact: true }).fill(value);
    if (valid) {
      await ui.saveRule(fall);
      await expect(ui.rule(fall).getByRole('status')).toContainText('v2');
    } else await expect(ui.rule(fall).getByRole('button', { name: 'Lưu thay đổi' })).toBeDisabled();
    expect(writes(s, '/household/escalation-rules/' + fall)).toHaveLength(valid ? 1 : 0);
  });
}
for (const [value, valid] of [
  [-1, false],
  [0, true],
  [59, true],
  [60, false],
] as const) {
  test('E2E2-ES-05 nhánh khẩn cấp ' + value, async ({ page, management: s }) => {
    const ui = new SettingsPage(page);
    await ui.open();
    await ui.openRule(fall);
    await ui
      .rule(fall)
      .getByLabel(/Nhánh khẩn cấp/)
      .fill(String(value));
    if (valid) {
      await ui.saveRule(fall);
      await expect(ui.rule(fall).getByRole('status')).toContainText('v2');
    } else await expect(ui.rule(fall).getByRole('button', { name: 'Lưu thay đổi' })).toBeDisabled();
    expect(writes(s, '/household/escalation-rules/' + fall)).toHaveLength(valid ? 1 : 0);
  });
}
for (const eventType of ['FIRE_SMOKE_DETECTED', 'WELLNESS_TIMEOUT']) {
  test('E2E2-ES-06 rule đặc biệt ' + eventType, async ({ page, management: s }) => {
    const ui = new SettingsPage(page);
    await ui.open();
    await ui.openRule(eventType);
    await expect(ui.rule(eventType).getByLabel(/Nhánh khẩn cấp/)).toHaveCount(0);
    if (eventType === 'WELLNESS_TIMEOUT')
      await expect(ui.rule(eventType).getByLabel(/T_low/)).toHaveCount(0);
    await ui.rule(eventType).getByLabel('Thời gian cơ sở (T_wait)', { exact: true }).fill('120');
    await ui.saveRule(eventType);
    await expect(ui.rule(eventType).getByRole('status')).toContainText('v2');
    expect(
      writes(s, '/household/escalation-rules/' + eventType)[0].body.highWaitSeconds,
    ).toBeNull();
  });
}
test('E2E2-ES-07 dirty cancel và preset', async ({ page, management: s }) => {
  const ui = new SettingsPage(page);
  await ui.open();
  await ui.openRule(fall);
  await expect(ui.rule(fall).getByRole('button', { name: 'Lưu thay đổi' })).toBeDisabled();
  await ui.rule(fall).getByRole('button', { name: '2 phút', exact: true }).click();
  await expect(ui.rule(fall).getByLabel('Thời gian cơ sở (T_wait)', { exact: true })).toHaveValue(
    '120',
  );
  await ui.rule(fall).getByRole('button', { name: 'Hủy', exact: true }).click();
  await expect(ui.rule(fall).getByLabel('Thời gian cơ sở (T_wait)', { exact: true })).toHaveValue(
    '60',
  );
  expect(writes(s, '/household/escalation-rules/' + fall)).toHaveLength(0);
});
test('E2E2-ES-08 conflict tải lại rồi lưu đúng version', async ({ page, management: s }) => {
  s.failures['PUT /household/escalation-rules/' + fall] = {
    status: 409,
    message: 'Version conflict',
    once: true,
  };
  const ui = new SettingsPage(page);
  await ui.open();
  await ui.openRule(fall);
  await ui.rule(fall).getByLabel(/T_low/).fill('0.5');
  await ui.saveRule(fall);
  await expect(ui.rule(fall).getByRole('alert')).toContainText('Cấu hình đã thay đổi');
  s.rules[0].version = 2;
  await ui.rule(fall).getByRole('button', { name: 'Tải lại ngay' }).click();
  await ui.openRule(fall);
  await ui.rule(fall).getByLabel(/T_low/).fill('0.6');
  await ui.saveRule(fall);
  await expect(ui.rule(fall).getByRole('status')).toContainText('v3');
  expect(writes(s, '/household/escalation-rules/' + fall).at(-1)?.body.expectedVersion).toBe(2);
});
test('E2E2-ES-09 rule API lỗi đúng vị trí và thử lại', async ({ page, management: s }) => {
  s.failures['PUT /household/escalation-rules/' + fall] = {
    status: 403,
    message: 'Rule không được sửa',
    once: true,
  };
  const ui = new SettingsPage(page);
  await ui.open();
  await ui.openRule(fall);
  await ui.rule(fall).getByLabel(/T_low/).fill('0.5');
  await ui.saveRule(fall);
  await expect(ui.rule(fall).getByRole('alert')).toContainText('Rule không được sửa');
  expect(s.rules[0].version).toBe(1);
  await ui.saveRule(fall);
  await expect(ui.rule(fall).getByRole('status')).toContainText('v2');
});
test('E2E2-ES-10 một rule bận không gửi trùng hay đổi rule khác', async ({
  page,
  management: s,
}) => {
  const gate = deferRequest();
  s.gates['PUT /household/escalation-rules/' + fall] = gate.promise;
  const other = structuredClone(s.rules[1]);
  const ui = new SettingsPage(page);
  try {
    await ui.open();
    await ui.openRule(fall);
    await ui.rule(fall).getByLabel(/T_low/).fill('0.5');
    await ui.saveRule(fall);
    await expect(ui.rule(fall).getByRole('button', { name: 'Đang lưu…' })).toBeDisabled();
  } finally {
    gate.release();
  }
  await expect(ui.rule(fall).getByRole('status')).toContainText('v2');
  expect(s.rules[1]).toEqual(other);
  expect(writes(s, '/household/escalation-rules/' + fall)).toHaveLength(1);
});
