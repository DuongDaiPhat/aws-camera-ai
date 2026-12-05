import {
  test,
  expect,
  makeSchedule,
  makeCheck,
  CAMERA_A,
  VIEWER_ID,
  deferRequest,
  type ManagementState,
} from '../fixtures/mocks/management.mocks';
import { HouseholdPage } from '../pages/household.page';

const writes = (s: ManagementState, path: string) =>
  s.requests.filter((r) => r.method !== 'GET' && r.path === path);
const memberName = 'Lê Hồng Ngọc';
const viewer = {
  fullName: 'Người xem E2E',
  email: 'e2e-viewer@example.test',
  password: 'test-only-passphrase',
};
const contact = { name: 'Liên hệ E2E', phone: '0901234567', priority: 1, isEnabled: true };

test('E2E2-HH-03 Cognito sub lỗi giữ form', async ({ page, management: s }) => {
  s.household.authProvider = 'cognito';
  s.account.authProvider = 'cognito';
  s.failures['POST /household/members'] = { status: 409, message: 'Cognito sub đã liên kết' };
  const ui = new HouseholdPage(page);
  await ui.open();
  await ui.createViewer({
    email: viewer.email,
    fullName: viewer.fullName,
    cognitoSub: 'invalid-test-sub',
  });
  await expect(ui.viewerForm).toBeVisible();
  await expect(ui.region.getByRole('alert')).toContainText('Cognito sub đã liên kết');
  expect(s.household.members).toHaveLength(2);
});
test('E2E2-HH-04 mở lại quyền đã lưu đúng checkbox', async ({ page, management: s }) => {
  s.household.members[1].grants = [{ cameraId: CAMERA_A, canLive: true, canPlayback: false }];
  const ui = new HouseholdPage(page);
  await ui.open();
  await ui.region
    .getByRole('article')
    .filter({ hasText: memberName })
    .getByRole('button', { name: 'Quyền camera' })
    .click();
  const form = page.getByRole('form', { name: 'Quyền camera của ' + memberName });
  await expect(form.getByLabel('Xem trực tiếp Camera phòng khách', { exact: true })).toBeChecked();
  await expect(form.getByLabel('Xem lại Camera phòng khách', { exact: true })).not.toBeChecked();
  await form.getByRole('button', { name: 'Hủy', exact: true }).click();
  expect(writes(s, '/household/members/' + VIEWER_ID + '/cameras')).toHaveLength(0);
});
test('E2E2-HH-05 lưu quyền bị từ chối không sửa canonical', async ({ page, management: s }) => {
  s.failures['PUT /household/members/' + VIEWER_ID + '/cameras'] = {
    status: 403,
    message: 'Không được đổi quyền',
  };
  const ui = new HouseholdPage(page);
  await ui.open();
  await ui.setCameraGrants(memberName, [
    { cameraId: CAMERA_A, cameraName: 'Camera phòng khách', canLive: true, canPlayback: true },
  ]);
  await expect(ui.region.getByRole('alert')).toContainText('Không được đổi quyền');
  expect(s.household.members[1].grants).toEqual([]);
});
test('E2E2-HH-10 hủy form trước khi gửi không tạo thành viên', async ({ page, management: s }) => {
  const ui = new HouseholdPage(page);
  await ui.open();
  await ui.region.getByRole('button', { name: 'Thêm thành viên', exact: true }).click();
  await ui.viewerForm.getByLabel('Họ tên').fill('Hủy trước gửi');
  await ui.viewerForm.getByRole('button', { name: 'Hủy', exact: true }).click();
  await expect(ui.viewerForm).toHaveCount(0);
  expect(writes(s, '/household/members')).toHaveLength(0);
});
for (const label of ['Khoảng theo dõi (giờ)', 'Thời gian phản hồi (giây)']) {
  test('E2E2-WL-05 bỏ trống ' + label, async ({ page, management: s }) => {
    const ui = new HouseholdPage(page);
    await ui.openWellness();
    await ui.wellnessForm.getByLabel('Người được giám sát').selectOption(VIEWER_ID);
    await ui.wellnessForm.getByLabel(label, { exact: true }).fill('');
    await ui.wellnessForm.getByRole('button', { name: 'Lưu lịch' }).click();
    expect(writes(s, '/wellness-schedules')).toHaveLength(0);
  });
}
test('E2E2-WL-06 camera tắt không hiện trong form, mảng rỗng được giữ', async ({
  page,
  management: s,
}) => {
  s.cameras[1].isEnabled = false;
  const ui = new HouseholdPage(page);
  await ui.openWellness();
  await expect(ui.wellnessForm.getByLabel('Camera nhà bếp', { exact: true })).toHaveCount(0);
  await ui.saveSchedule(makeSchedule());
  await expect(page.getByRole('heading', { name: 'Buổi sáng', exact: true })).toBeVisible();
  expect(writes(s, '/wellness-schedules')[0].body.cameraIds).toEqual([]);
});
for (const [status, label] of [
  ['PENDING', 'Chờ đánh giá'],
  ['PROCESSING', 'Đang đánh giá'],
  ['SKIPPED_ACTIVITY', 'Đã ghi nhận hoạt động'],
  ['SKIPPED_AWAY', 'Đã rời nhà'],
  ['SKIPPED_DISABLED', 'Lịch đã tắt'],
  ['SKIPPED_SUPERSEDED', 'Đã có yêu cầu hoặc lịch đã đổi'],
  ['MISSED', 'Bỏ lỡ lịch'],
  ['ALERT_CREATED', 'Đã tạo yêu cầu'],
] as const) {
  test('E2E2-WL-10 trạng thái ' + status, async ({ page, management: s }) => {
    s.checks = [{ ...makeCheck(), status, eventStatus: null }];
    await new HouseholdPage(page).openWellness();
    await expect(page.getByRole('heading', { name: label, exact: true })).toBeVisible();
  });
}
test('E2E2-WL-11 lượt đã kết thúc không hiện nút xác nhận', async ({ page, management: s }) => {
  s.checks = [{ ...makeCheck(), residentUserId: s.user.id, eventStatus: 'RESOLVED' }];
  await new HouseholdPage(page).openWellness();
  await expect(page.getByRole('heading', { name: 'Đã xác nhận ổn', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tôi ổn', exact: true })).toHaveCount(0);
});

test('E2E2-HH-01 danh sách, empty và lỗi tải hộ', async ({ page, management: _s }) => {
  const ui = new HouseholdPage(page);
  await ui.open();
  await expect(ui.region.getByRole('heading', { name: /Lê Hồng Ngọc/ })).toBeVisible();
  await expect(ui.region.getByText('Chưa có liên hệ khẩn cấp.')).toBeVisible();
});
test('E2E2-HH-01 lỗi GET không báo dữ liệu thành công', async ({ page, management: s }) => {
  s.failures['GET /household'] = { status: 503, message: 'Hộ tạm ngừng' };
  await new HouseholdPage(page).open();
  await expect(page.getByRole('alert').filter({ hasText: 'Hộ tạm ngừng' })).toBeVisible();
});
for (const length of [9, 10, 128]) {
  test('E2E2-HH-02 mật khẩu JWT độ dài ' + length, async ({ page, management: s }) => {
    const ui = new HouseholdPage(page);
    await ui.open();
    await ui.createViewer({ ...viewer, password: 'a'.repeat(length) });
    if (length < 10) {
      expect(
        await ui.viewerForm
          .getByLabel('Mật khẩu cấp cho thành viên')
          .evaluate((input: HTMLInputElement) => input.validity.tooShort),
      ).toBe(true);
      expect(writes(s, '/household/members')).toHaveLength(0);
    } else {
      await expect(ui.viewerForm).toHaveCount(0);
      expect(writes(s, '/household/members')).toHaveLength(1);
      expect(s.household.members.at(-1)?.grants).toEqual([]);
      await expect(ui.region.getByRole('heading', { name: /Người xem E2E/ })).toBeVisible();
    }
  });
}
test('E2E2-HH-02 thiếu họ tên/email không gửi', async ({ page, management: s }) => {
  const ui = new HouseholdPage(page);
  await ui.open();
  await ui.createViewer({ ...viewer, fullName: '', email: '' });
  expect(writes(s, '/household/members')).toHaveLength(0);
  await expect(ui.viewerForm.getByLabel('Họ tên')).toHaveValue('');
});
test('E2E2-HH-03 Cognito dùng sub thay mật khẩu', async ({ page, management: s }) => {
  s.household.authProvider = 'cognito';
  s.account.authProvider = 'cognito';
  const ui = new HouseholdPage(page);
  await ui.open();
  await ui.createViewer({
    fullName: viewer.fullName,
    email: viewer.email,
    cognitoSub: 'synthetic-sub',
  });
  await expect(ui.viewerForm).toHaveCount(0);
  expect(writes(s, '/household/members')[0].body).toEqual({
    email: viewer.email,
    fullName: viewer.fullName,
    cognitoSub: 'synthetic-sub',
  });
});
test('E2E2-HH-04 lưu và bỏ quyền từng camera', async ({ page, management: s }) => {
  const ui = new HouseholdPage(page);
  await ui.open();
  await ui.setCameraGrants(memberName, [
    { cameraId: CAMERA_A, cameraName: 'Camera phòng khách', canLive: true, canPlayback: false },
  ]);
  await expect(page.getByRole('form', { name: 'Quyền camera của ' + memberName })).toHaveCount(0);
  expect(writes(s, '/household/members/' + VIEWER_ID + '/cameras')[0].body.grants).toContainEqual({
    cameraId: CAMERA_A,
    canLive: true,
    canPlayback: false,
  });
  await ui.setCameraGrants(memberName, []);
  await expect.poll(() => writes(s, '/household/members/' + VIEWER_ID + '/cameras').length).toBe(2);
  expect(
    s.household.members
      .find((m) => m.id === VIEWER_ID)
      ?.grants.every((g) => !g.canLive && !g.canPlayback),
  ).toBe(true);
});
for (const [status, message] of [
  [409, 'Email đã tồn tại'],
  [403, 'Không đủ quyền'],
] as const) {
  test('E2E2-HH-05 API từ chối ' + status, async ({ page, management: s }) => {
    s.failures['POST /household/members'] = { status, message };
    const ui = new HouseholdPage(page);
    await ui.open();
    await ui.createViewer(viewer);
    await expect(ui.region.getByRole('alert')).toContainText(message);
    expect(s.household.members).toHaveLength(2);
    await expect(ui.viewerForm).toBeVisible();
  });
}
test('E2E2-HH-06 hủy và xác nhận xóa thành viên', async ({ page, management: s }) => {
  const ui = new HouseholdPage(page);
  await ui.open();
  const member = ui.region.getByRole('article').filter({ hasText: memberName });
  await member.getByRole('button', { name: 'Xóa khỏi hộ' }).click();
  await ui.region.getByRole('alert').getByRole('button', { name: 'Hủy' }).click();
  expect(writes(s, '/household/members/' + VIEWER_ID)).toHaveLength(0);
  await member.getByRole('button', { name: 'Xóa khỏi hộ' }).click();
  await ui.region.getByRole('button', { name: 'Xác nhận xóa' }).click();
  await expect(member).toHaveCount(0);
  expect(writes(s, '/household/members/' + VIEWER_ID)).toHaveLength(1);
});
test('E2E2-HH-07 chủ hộ không có quyền sửa/xóa Viewer', async ({ page, management: s }) => {
  const ui = new HouseholdPage(page);
  await ui.open();
  const owner = ui.region.getByRole('article').filter({ hasText: s.user.email });
  await expect(owner.getByRole('button', { name: 'Xóa khỏi hộ' })).toHaveCount(0);
  await expect(owner.getByRole('button', { name: 'Quyền camera' })).toHaveCount(0);
});
test('E2E2-HH-08 thêm sửa tắt liên hệ và chuẩn hóa', async ({ page, management: s }) => {
  const ui = new HouseholdPage(page);
  await ui.open();
  await ui.openContact();
  await ui.saveContact(contact);
  await expect(ui.contactForm).toHaveCount(0);
  await expect(ui.region.getByText('+84901234567', { exact: true })).toBeVisible();
  await ui.openContact(contact.name);
  await ui.saveContact({ ...contact, name: 'Liên hệ sửa', isEnabled: false });
  await expect(ui.contactForm).toHaveCount(0);
  expect(s.household.contacts[0]).toMatchObject({
    name: 'Liên hệ sửa',
    isEnabled: false,
    phone: '+84901234567',
  });
});
test('E2E2-HH-08 số sai chặn submit', async ({ page, management: s }) => {
  const ui = new HouseholdPage(page);
  await ui.open();
  await ui.openContact();
  await ui.saveContact({ ...contact, phone: 'abc' });
  expect(writes(s, '/household/contacts')).toHaveLength(0);
  await expect(ui.contactForm).toBeVisible();
});
test('E2E2-HH-09 giới hạn ba liên hệ mở lại sau xóa', async ({ page, management: s }) => {
  s.household.contacts = [1, 2, 3].map((i) => ({
    ...contact,
    id: 'contact-' + i,
    name: 'Liên hệ ' + i,
    priority: i,
    isVerified: false,
  }));
  const ui = new HouseholdPage(page);
  await ui.open();
  await expect(ui.region.getByRole('button', { name: 'Thêm liên hệ' })).toBeDisabled();
  await ui.region.getByRole('button', { name: 'Xóa', exact: true }).first().click();
  await ui.region.getByRole('button', { name: 'Xác nhận xóa' }).click();
  await expect(ui.region.getByRole('button', { name: 'Thêm liên hệ' })).toBeEnabled();
  expect(s.household.contacts).toHaveLength(2);
});
test('E2E2-HH-10 mutation chậm không gửi trùng', async ({ page, management: s }) => {
  const gate = deferRequest();
  s.gates['POST /household/members'] = gate.promise;
  try {
    const ui = new HouseholdPage(page);
    await ui.open();
    await ui.createViewer(viewer);
    await expect.poll(() => writes(s, '/household/members').length).toBe(1);
    await expect(ui.viewerForm.getByRole('button', { name: /Đang tạo/ })).toBeDisabled();
  } finally {
    gate.release();
  }
  await expect(page.getByRole('heading', { name: /Người xem E2E/ })).toBeVisible();
});

test('E2E2-WL-01 rỗng, dữ liệu và retry khi GET lỗi', async ({ page, management: s }) => {
  s.failures['GET /wellness-schedules'] = { status: 503, message: 'Lỗi tải lịch', once: true };
  const ui = new HouseholdPage(page);
  await ui.openWellness();
  await expect(page.getByRole('alert').filter({ hasText: 'Lỗi tải lịch' })).toBeVisible();
  await page.getByRole('button', { name: 'Thử lại', exact: true }).click();
  await expect(page.getByText('Chưa có lịch kiểm tra.', { exact: true })).toBeVisible();
  await expect(page.getByText('Chưa có lượt kiểm tra.', { exact: true })).toBeVisible();
});
test('E2E2-WL-02 không có người liên kết', async ({ page, setupManagement }) => {
  const s = await setupManagement('unlinked');
  const ui = new HouseholdPage(page);
  await ui.openWellness();
  await expect(page.getByText(/Cần đăng ký khuôn mặt và liên kết tài khoản/)).toBeVisible();
  await ui.wellnessForm.getByRole('button', { name: 'Lưu lịch' }).click();
  expect(writes(s, '/wellness-schedules')).toHaveLength(0);
});
test('E2E2-WL-03 tạo lịch múi giờ Việt Nam đọc lại sau reload', async ({ page, management: s }) => {
  const ui = new HouseholdPage(page);
  await ui.openWellness();
  const input = { ...makeSchedule(), name: 'Lịch E2E', daysOfWeek: [1, 3, 7] };
  await ui.saveSchedule(input);
  await expect(page.getByRole('heading', { name: 'Lịch E2E', exact: true })).toBeVisible();
  expect(writes(s, '/wellness-schedules')[0].body).toMatchObject({
    residentUserId: VIEWER_ID,
    timezone: 'Asia/Ho_Chi_Minh',
    daysOfWeek: [1, 3, 7],
    graceSeconds: 300,
    checkAt: '08:00',
  });
  await page.reload();
  await ui.openWellness();
  await expect(page.getByRole('heading', { name: 'Lịch E2E', exact: true })).toBeVisible();
  await expect(
    page
      .getByRole('article')
      .filter({ has: page.getByRole('heading', { name: 'Lịch E2E', exact: true }) }),
  ).toContainText('08:00');
});
test('E2E2-WL-04 thiếu trường và bỏ hết ngày', async ({ page, management: s }) => {
  const ui = new HouseholdPage(page);
  await ui.openWellness();
  await ui.saveSchedule({ ...makeSchedule(), name: '' });
  expect(writes(s, '/wellness-schedules')).toHaveLength(0);
  for (let day = 1; day <= 7; day++)
    await ui.wellnessForm
      .getByLabel(day === 7 ? 'Chủ nhật' : 'Thứ ' + (day + 1), { exact: true })
      .uncheck();
  await expect(ui.wellnessForm.getByRole('button', { name: 'Lưu lịch' })).toBeDisabled();
  await expect(ui.wellnessForm.getByLabel('Tên lịch')).toHaveAttribute('maxlength', '100');
});
for (const [field, value, valid] of [
  ['lookbackHours', 0, false],
  ['lookbackHours', 1, true],
  ['lookbackHours', 24, true],
  ['lookbackHours', 25, false],
  ['graceSeconds', 59, false],
  ['graceSeconds', 60, true],
  ['graceSeconds', 3600, true],
  ['graceSeconds', 3601, false],
] as const) {
  test('E2E2-WL-05 biên ' + field + '=' + value, async ({ page, management: s }) => {
    const ui = new HouseholdPage(page);
    await ui.openWellness();
    await ui.saveSchedule({ ...makeSchedule(), [field]: value });
    if (valid) {
      await expect(page.getByRole('heading', { name: 'Buổi sáng', exact: true })).toBeVisible();
      expect(writes(s, '/wellness-schedules')[0].body[field]).toBe(value);
    } else {
      expect(writes(s, '/wellness-schedules')).toHaveLength(0);
      await expect(ui.wellnessForm).toBeVisible();
    }
  });
}
test('E2E2-WL-06 camera trống dùng tất cả, camera cụ thể đúng ID', async ({
  page,
  management: s,
}) => {
  const ui = new HouseholdPage(page);
  await ui.openWellness();
  await ui.wellnessForm.getByLabel('Camera phòng khách', { exact: true }).check();
  await ui.saveSchedule(makeSchedule());
  await expect.poll(() => writes(s, '/wellness-schedules').length).toBe(1);
  expect(writes(s, '/wellness-schedules')[0].body.cameraIds).toEqual([CAMERA_A]);
});
test('E2E2-WL-07 sửa và hủy không tạo bản ghi khác', async ({ page, management: s }) => {
  s.schedules = [makeSchedule()];
  const ui = new HouseholdPage(page);
  await ui.openWellness();
  const row = page
    .getByRole('article')
    .filter({ has: page.getByRole('heading', { name: 'Buổi sáng', exact: true }) });
  await row.getByRole('button', { name: 'Sửa', exact: true }).click();
  await ui.wellnessForm.getByLabel('Tên lịch').fill('Bỏ thay đổi');
  await ui.wellnessForm.getByRole('button', { name: 'Hủy sửa' }).click();
  expect(writes(s, '/wellness-schedules/schedule-01')).toHaveLength(0);
  await row.getByRole('button', { name: 'Sửa', exact: true }).click();
  await ui.wellnessForm.getByLabel('Tên lịch').fill('Lịch sửa');
  await ui.wellnessForm.getByRole('button', { name: 'Lưu lịch' }).click();
  await expect(page.getByRole('heading', { name: 'Lịch sửa', exact: true })).toBeVisible();
  expect(writes(s, '/wellness-schedules')).toHaveLength(0);
});
test('E2E2-WL-08 bật tắt và từ chối khi chưa liên kết Telegram', async ({
  page,
  management: s,
}) => {
  s.schedules = [makeSchedule()];
  const ui = new HouseholdPage(page);
  await ui.openWellness();
  const row = page.getByRole('article').filter({ hasText: 'Buổi sáng' });
  await row.getByRole('button', { name: 'Bật', exact: true }).click();
  await expect(row.getByRole('button', { name: 'Tắt', exact: true })).toBeVisible();
  await row.getByRole('button', { name: 'Tắt', exact: true }).click();
  await expect(row.getByRole('button', { name: 'Bật', exact: true })).toBeVisible();
  s.failures['PATCH /wellness-schedules/schedule-01'] = {
    status: 400,
    message: 'Cần liên kết Telegram',
  };
  await row.getByRole('button', { name: 'Bật', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Cần liên kết Telegram' })).toBeVisible();
  expect(s.schedules[0].isEnabled).toBe(false);
});
test('E2E2-WL-09 xóa lỗi giữ lịch, thành công bỏ lịch', async ({ page, management: s }) => {
  s.schedules = [makeSchedule()];
  s.failures['DELETE /wellness-schedules/schedule-01'] = {
    status: 503,
    message: 'Chưa xóa được',
    once: true,
  };
  await new HouseholdPage(page).openWellness();
  const row = page.getByRole('article').filter({ hasText: 'Buổi sáng' });
  await row.getByRole('button', { name: 'Xóa', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Chưa xóa được' })).toBeVisible();
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Xóa', exact: true }).click();
  await expect(row).toHaveCount(0);
});
for (const presence of ['HOME', 'AWAY', 'UNKNOWN'] as const) {
  test('E2E2-WL-10 hiện diện ' + presence, async ({ page, management: s }) => {
    s.checks = [{ ...makeCheck(), presenceState: presence, decisionReason: 'E2E decision' }];
    await new HouseholdPage(page).openWellness();
    await expect(page.getByText('E2E decision', { exact: true })).toBeVisible();
    await expect(
      page.getByText(
        presence === 'HOME'
          ? 'Ở nhà'
          : presence === 'AWAY'
            ? 'Đã rời nhà'
            : 'Chưa đủ bằng chứng hiện diện',
        { exact: false },
      ),
    ).toBeVisible();
  });
}
test('E2E2-WL-11 không xác nhận check của người khác hoặc chưa gửi', async ({
  page,
  management: s,
}) => {
  s.checks = [makeCheck(), { ...makeCheck(2), residentUserId: s.user.id, requestSentAt: null }];
  await new HouseholdPage(page).openWellness();
  await expect(page.getByRole('button', { name: 'Tôi ổn', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Cần giúp đỡ', exact: true })).toHaveCount(0);
});
test('E2E2-WL-12 phân trang 20 lượt không lẫn dữ liệu', async ({ page, management: s }) => {
  s.checks = Array.from({ length: 21 }, (_, i) => ({
    ...makeCheck(i),
    decisionReason: 'Lượt ' + i,
  }));
  await new HouseholdPage(page).openWellness();
  await expect(page.getByRole('button', { name: 'Trang trước' })).toBeDisabled();
  await page.getByRole('button', { name: 'Trang sau' }).click();
  await expect(page.getByText('Lượt 20', { exact: true })).toBeVisible();
  await expect(page.getByText('Lượt 0', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Trang sau' })).toBeDisabled();
  expect(s.requests.filter((r) => r.path === '/wellness-checks').at(-1)?.query).toContain('page=2');
});

test('E2E2-WL-12 response trang 2 đến muộn không ghi đè trang 1', async ({
  page,
  management: s,
}) => {
  s.checks = Array.from({ length: 21 }, (_, i) => ({
    ...makeCheck(i),
    decisionReason: 'Lượt ' + i,
  }));
  await new HouseholdPage(page).openWellness();
  await expect(page.getByText('Lượt 0', { exact: true })).toBeVisible();
  const gate = deferRequest();
  s.gates['GET /wellness-checks?page=2&pageSize=20'] = gate.promise;
  const stale = page.waitForResponse((r) => r.url().includes('/wellness-checks?page=2&'));
  try {
    await page.getByRole('button', { name: 'Trang sau' }).click();
    await expect
      .poll(
        () =>
          s.requests.filter((r) => r.path === '/wellness-checks' && r.query.includes('page=2'))
            .length,
      )
      .toBeGreaterThan(0);
    const latest = page.waitForResponse((r) => r.url().includes('/wellness-checks?page=1&'));
    await page.getByRole('button', { name: 'Trang trước' }).click();
    await (await latest).finished();
    await expect(page.getByText('Lượt 0', { exact: true })).toBeVisible();
  } finally {
    gate.release();
  }
  await (await stale).finished();
  // Wait for the completed response to cross the browser's rendering boundary.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(page.getByRole('button', { name: 'Trang trước' })).toBeDisabled();
  // Snapshot immediately after render; waiting 10s could hide corruption via the 5s auto-refresh.
  expect(await page.getByText('Lượt 0', { exact: true }).isVisible()).toBe(true);
  expect(await page.getByText('Lượt 20', { exact: true }).count()).toBe(0);
});
