import path from 'node:path';
import {
  test,
  expect,
  makeFace,
  makeZone,
  CAMERA_A,
  CAMERA_B,
  VIEWER_ID,
  deferRequest,
  type ManagementState,
} from '../fixtures/mocks/management.mocks';
import { KnownFacesPage } from '../pages/known-faces.page';
import { ZonesPage } from '../pages/zones.page';

const asset = (name = 'image.png') => path.resolve('e2e/fixtures/assets/management', name);
const requests = (s: ManagementState, method: string, route: string) =>
  s.requests.filter((r) => r.method === method && r.path === route);
const triangle: [number, number][] = [
  [0.15, 0.15],
  [0.85, 0.15],
  [0.5, 0.85],
];

test('E2E2-NF-09 liên kết và đổi Viewer', async ({ page, management: s }) => {
  const second = {
    ...s.household.members[1],
    id: 'viewer-second',
    email: 'second@example.test',
    fullName: 'Viewer hai',
  };
  s.household.members.push(second);
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openEdit('Bà Lan');
  await ui.fillIdentity('Bà Lan', 'Bà', second.id);
  await ui.saveEdit();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  expect(requests(s, 'PATCH', '/known-faces/face-01').at(-1)?.body.linkedUserId).toBe(second.id);
  await ui.openEdit('Bà Lan');
  await ui.fillIdentity('Bà Lan', 'Bà', VIEWER_ID);
  await ui.saveEdit();
  await expect(page.getByRole('dialog')).not.toBeVisible();
  expect(requests(s, 'PATCH', '/known-faces/face-01').at(-1)?.body.linkedUserId).toBe(VIEWER_ID);
});
test('E2E2-NF-10 tên 120 quan hệ 60 gửi đủ và không vượt giới hạn', async ({
  page,
  management: s,
}) => {
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openCreate();
  await ui.fillIdentity('a'.repeat(125), 'b'.repeat(65));
  await ui.uploadImages([asset()]);
  await expect(ui.createForm.getByLabel('Tên', { exact: true })).toHaveValue('a'.repeat(120));
  await expect(ui.createForm.getByLabel('Quan hệ')).toHaveValue('b'.repeat(60));
  await ui.submitCreate();
  await expect(ui.createForm).toHaveCount(0);
  expect(requests(s, 'POST', '/known-faces')[0].body).toMatchObject({
    personName: 'a'.repeat(120),
    relationship: 'b'.repeat(60),
  });
});
test('E2E2-NF-11 xóa đã hoàn tất hiển thị đúng thông báo', async ({ page, management: s }) => {
  s.deleteRecognitionStatus = 'READY';
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.requestDelete('Bà Lan');
  const completed = page.waitForResponse(
    (r) => r.url().endsWith('/known-faces/face-01') && r.request().method() === 'DELETE',
  );
  await ui.confirmDelete();
  const response = await completed;
  expect(response.status()).toBe(204);
  expect(await response.text()).toBe('');
  await expect(
    ui.region.getByRole('status').filter({ hasText: 'Đã xóa vĩnh viễn dữ liệu khuôn mặt.' }),
  ).toBeVisible();
});
test('E2E2-NF-12 lỗi xóa giữ dialog và cho thử lại', async ({ page, management: s }) => {
  s.failures['DELETE /known-faces/face-01'] = { status: 503, message: 'Chưa thể xóa', once: true };
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.requestDelete('Bà Lan');
  await ui.confirmDelete();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Chưa thể xóa');
  expect(s.faces).toHaveLength(1);
  await ui.confirmDelete();
  await expect(ui.region.getByText('Chưa có hồ sơ nào.')).toBeVisible();
});
test('E2E2-ZN-05 chạm đỉnh trùng không thêm điểm thứ hai', async ({ page, setupManagement }) => {
  const s = await setupManagement('empty');
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.startCreate();
  await ui.drawPolygon([
    [0.3, 0.3],
    [0.3, 0.3],
  ]);
  await ui.fillZone({ name: 'Trùng đỉnh' });
  await expect(ui.region.getByText('1 đỉnh', { exact: true })).toBeVisible();
  await expect(ui.form.getByRole('button', { name: 'Lưu vùng' })).toBeDisabled();
  expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')).toHaveLength(0);
});
test('E2E2-ZN-06 kéo đỉnh thay tọa độ chuẩn hóa', async ({ page, setupManagement }) => {
  const s = await setupManagement('empty');
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.startCreate();
  await ui.drawPolygon(triangle);
  const canvas = await ui.canvas.boundingBox(),
    vertex = await ui.canvas.locator('circle').first().boundingBox();
  expect(canvas).not.toBeNull();
  expect(vertex).not.toBeNull();
  await page.mouse.move(vertex!.x + vertex!.width / 2, vertex!.y + vertex!.height / 2);
  await page.mouse.down();
  await page.mouse.move(canvas!.x + canvas!.width * 0.25, canvas!.y + canvas!.height * 0.3);
  await page.mouse.up();
  await ui.fillZone({ name: 'Đỉnh kéo' });
  await ui.save();
  await expect(ui.form).toHaveCount(0);
  const polygon = requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')[0].body
    .polygon as number[][];
  expect(polygon[0][0]).toBeCloseTo(0.25, 2);
  expect(polygon[0][1]).toBeCloseTo(0.3, 2);
});
test('E2E2-ZN-07 tên 60 ký tự và slug 64 ký tự', async ({ page, setupManagement }) => {
  const s = await setupManagement('empty');
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.startCreate();
  await ui.drawPolygon(triangle);
  await ui.fillZone({ name: 'a'.repeat(60), slug: 'z' + 'a'.repeat(63) });
  await ui.save();
  await expect(ui.form).toHaveCount(0);
  expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')[0].body).toMatchObject({
    name: 'a'.repeat(60),
    slug: 'z' + 'a'.repeat(63),
    activeFrom: null,
    activeTo: null,
  });
});
test('E2E2-ZN-08 xóa nội dung dwell trở về 0', async ({ page, setupManagement }) => {
  const s = await setupManagement('empty');
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.startCreate();
  await ui.drawPolygon(triangle);
  await ui.fillZone({ name: 'Dwell trống' });
  await ui.form.getByLabel('Thời gian lưu lại tối thiểu (giây)').fill('');
  await ui.save();
  await expect(ui.form).toHaveCount(0);
  expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')[0].body.minDwellSeconds).toBe(0);
});
test('E2E2-ZN-13 xóa lỗi giữ zone và thử lại', async ({ page, management: s }) => {
  s.failures['DELETE /zones/zone-01'] = { status: 503, message: 'Zone chưa xóa được', once: true };
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.requestDelete('Cửa bếp');
  await ui.confirmDelete();
  await expect(ui.region.getByRole('alert')).toContainText('Zone chưa xóa được');
  expect(s.zonesByCamera[CAMERA_A]).toHaveLength(1);
  await ui.confirmDelete();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect(s.zonesByCamera[CAMERA_A]).toHaveLength(0);
});
for (const scenario of ['empty', 'ready'] as const) {
  test('E2E2-NF-01 danh sách ' + scenario, async ({ page, setupManagement }) => {
    await setupManagement(scenario);
    const ui = new KnownFacesPage(page);
    await ui.open();
    if (scenario === 'empty')
      await expect(ui.region.getByText('Chưa có hồ sơ nào.', { exact: true })).toBeVisible();
    else
      await expect(ui.region.getByRole('heading', { name: 'Bà Lan', exact: true })).toBeVisible();
  });
}
test('E2E2-NF-02 loading, lỗi và tải lại', async ({ page, management: s }) => {
  const gate = deferRequest();
  s.gates['GET /known-faces'] = gate.promise;
  const ui = new KnownFacesPage(page);
  try {
    await ui.open();
    await expect(ui.region.getByRole('status')).toContainText('Đang tải danh sách');
  } finally {
    gate.release();
  }
  await expect(ui.region.getByRole('heading', { name: 'Bà Lan' })).toBeVisible();
  s.failures['GET /known-faces'] = { status: 503, message: 'Danh sách lỗi', once: true };
  await ui.region.getByRole('button', { name: 'Tải lại' }).click();
  await expect(ui.region.getByRole('alert')).toContainText('Danh sách lỗi');
  await ui.region.getByRole('button', { name: 'Tải lại' }).click();
  await expect(ui.region.getByRole('alert')).toHaveCount(0);
});
for (const [name, withImage] of [
  ['', true],
  ['   ', true],
  ['Người mới', false],
] as const) {
  test(
    'E2E2-NF-03 thiếu tên/ảnh ' + JSON.stringify([name, withImage]),
    async ({ page, management: s }) => {
      const ui = new KnownFacesPage(page);
      await ui.open();
      await ui.openCreate();
      await ui.fillIdentity(name);
      if (withImage) await ui.uploadImages([asset()]);
      await expect(
        ui.createForm.getByRole('button', { name: 'Đăng ký', exact: true }),
      ).toBeDisabled();
      expect(requests(s, 'POST', '/known-faces')).toHaveLength(0);
    },
  );
}
test('E2E2-NF-04 multipart và tải lại giữ người quen mới', async ({ page, management: s }) => {
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openCreate();
  await ui.fillIdentity('  Bác Hòa  ', 'Gia đình', VIEWER_ID);
  await ui.uploadImages([asset()]);
  await ui.submitCreate();
  await expect(ui.region.getByRole('heading', { name: 'Bác Hòa', exact: true })).toBeVisible();
  expect(requests(s, 'POST', '/known-faces')[0]).toMatchObject({
    body: {
      personName: 'Bác Hòa',
      relationship: 'Gia đình',
      linkedUserId: VIEWER_ID,
      faceSelections: '[null]',
    },
    files: ['image.png'],
  });
  expect(requests(s, 'POST', '/known-faces')[0].fileParts).toEqual([
    { field: 'images', name: 'image.png', mime: 'image/png' },
  ]);
  await page.reload();
  await ui.open();
  await expect(ui.region.getByRole('heading', { name: 'Bác Hòa', exact: true })).toBeVisible();
});
for (const format of ['jpg', 'png', 'webp']) {
  test('E2E2-NF-05 định dạng ' + format, async ({ page, management: s }) => {
    const ui = new KnownFacesPage(page);
    await ui.open();
    await ui.openCreate();
    await ui.fillIdentity('Ảnh ' + format);
    await ui.uploadImages([asset('image.' + format)]);
    await ui.submitCreate();
    await expect(
      ui.region.getByRole('heading', { name: 'Ảnh ' + format, exact: true }),
    ).toBeVisible();
    expect(requests(s, 'POST', '/known-faces')[0].files).toEqual(['image.' + format]);
  });
}
test('E2E2-NF-05 chỉ giữ năm trong sáu ảnh', async ({ page, management: s }) => {
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openCreate();
  await ui.fillIdentity('Năm ảnh');
  await ui.uploadImages(Array.from({ length: 6 }, (_, i) => asset('image-' + i + '.png')));
  await expect(ui.createForm.getByRole('img')).toHaveCount(5);
  await ui.submitCreate();
  await expect(ui.region.getByRole('heading', { name: 'Năm ảnh' })).toBeVisible();
  expect(requests(s, 'POST', '/known-faces')[0].files).toHaveLength(5);
});
test('E2E2-NF-06 gỡ ảnh giữa rồi thêm lại', async ({ page, management: s }) => {
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openCreate();
  await ui.fillIdentity('Chọn lại');
  await ui.uploadImages([asset('image-0.png'), asset('image-1.png'), asset('image-2.png')]);
  await ui.createForm.getByRole('button', { name: 'Bỏ ảnh', exact: true }).nth(1).click();
  await ui.uploadImages([asset('image-3.png')]);
  await ui.submitCreate();
  await expect(ui.region.getByRole('heading', { name: 'Chọn lại' })).toBeVisible();
  expect(requests(s, 'POST', '/known-faces')[0]).toMatchObject({
    files: ['image-0.png', 'image-2.png', 'image-3.png'],
    body: { faceSelections: '[null,null,null]' },
  });
});
test('E2E2-NF-07 nhiều mặt chọn đúng ảnh và gửi lại', async ({ page, management: s }) => {
  s.failures['POST /known-faces'] = {
    status: 422,
    message: 'Hãy chọn khuôn mặt',
    once: true,
    details: {
      images: [
        {
          imageIndex: 1,
          faces: [
            { faceIndex: 0, boundingBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.3 } },
            { faceIndex: 1, boundingBox: { x: 0.6, y: 0.1, width: 0.2, height: 0.3 } },
          ],
        },
      ],
    },
  };
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openCreate();
  await ui.fillIdentity('Chọn khuôn mặt');
  await ui.uploadImages([asset('image-0.png'), asset('image-1.png')]);
  await ui.submitCreate();
  await expect(ui.createForm.getByRole('alert')).toContainText('Hãy chọn khuôn mặt');
  await ui.chooseFace('image-1.png', 1);
  await ui.submitCreate();
  await expect(ui.region.getByRole('heading', { name: 'Chọn khuôn mặt' })).toBeVisible();
  expect(requests(s, 'POST', '/known-faces').at(-1)).toMatchObject({
    files: ['image-0.png', 'image-1.png'],
    body: { faceSelections: '[null,1]' },
  });
});
for (const [file, status, message] of [
  ['image.png', 422, 'Không tìm thấy khuôn mặt'],
  ['broken.png', 415, 'Ảnh không hợp lệ'],
] as const) {
  test('E2E2-NF-08 server từ chối ' + file, async ({ page, management: s }) => {
    s.failures['POST /known-faces'] = { status, message };
    const ui = new KnownFacesPage(page);
    await ui.open();
    await ui.openCreate();
    await ui.fillIdentity('Giữ dữ liệu');
    await ui.uploadImages([asset(file)]);
    await ui.submitCreate();
    await expect(ui.createForm.getByRole('alert')).toContainText(message);
    await expect(ui.createForm.getByLabel('Tên', { exact: true })).toHaveValue('Giữ dữ liệu');
    expect(s.faces).toHaveLength(1);
  });
}
test('E2E2-NF-09 sửa và bỏ liên kết Viewer', async ({ page, management: s }) => {
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openEdit('Bà Lan');
  await ui.fillIdentity('Bà Lan sửa', 'Bà ngoại', '');
  await ui.saveEdit();
  await expect(ui.region.getByRole('heading', { name: 'Bà Lan sửa' })).toBeVisible();
  expect(requests(s, 'PATCH', '/known-faces/face-01')[0].body).toEqual({
    personName: 'Bà Lan sửa',
    relationship: 'Bà ngoại',
    linkedUserId: null,
  });
});
test('E2E2-NF-10 độ dài và chuỗi HTML chỉ hiển thị text', async ({ page, management: s }) => {
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openCreate();
  await ui.fillIdentity('a'.repeat(120), 'b'.repeat(60));
  await ui.uploadImages([asset()]);
  await expect(ui.createForm.getByLabel('Tên', { exact: true })).toHaveAttribute(
    'maxlength',
    '120',
  );
  await expect(ui.createForm.getByLabel('Quan hệ')).toHaveAttribute('maxlength', '60');
  await ui.fillIdentity('<img src=x onerror=alert(1)>');
  await ui.submitCreate();
  await expect(
    ui.region.getByRole('heading', { name: '<img src=x onerror=alert(1)>', exact: true }),
  ).toBeVisible();
  expect(s.faces.at(-1)?.personName).toBe('<img src=x onerror=alert(1)>');
});
test('E2E2-NF-11 hủy xóa, 202 và trạng thái chờ nhận diện', async ({ page, management: s }) => {
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.requestDelete('Bà Lan');
  await page.getByRole('dialog').getByRole('button', { name: 'Hủy', exact: true }).click();
  expect(requests(s, 'DELETE', '/known-faces/face-01')).toHaveLength(0);
  await ui.requestDelete('Bà Lan');
  await ui.confirmDelete();
  await expect(ui.region.getByRole('heading', { name: 'Bà Lan', exact: true })).toHaveCount(0);
  await expect(ui.region.getByRole('status').filter({ hasText: 'đang chờ đồng bộ' })).toBeVisible();
  expect(requests(s, 'DELETE', '/known-faces/face-01')).toHaveLength(1);
});
test('E2E2-NF-12 sửa lỗi và lưu chậm không gửi trùng', async ({ page, management: s }) => {
  const ui = new KnownFacesPage(page);
  await ui.open();
  await ui.openEdit('Bà Lan');
  s.failures['PATCH /known-faces/face-01'] = { status: 503, message: 'Chưa lưu được', once: true };
  await ui.fillIdentity('Tên mới');
  await ui.saveEdit();
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('Chưa lưu được');
  const gate = deferRequest();
  s.gates['PATCH /known-faces/face-01'] = gate.promise;
  try {
    await ui.saveEdit();
    await expect(page.getByRole('button', { name: 'Lưu thông tin' })).toBeDisabled();
  } finally {
    gate.release();
  }
  await expect(ui.region.getByRole('heading', { name: 'Tên mới' })).toBeVisible();
  expect(requests(s, 'PATCH', '/known-faces/face-01')).toHaveLength(2);
});
test('E2E2-NF-13 phân trang và xóa dòng cuối', async ({ page, management: s }) => {
  s.faces = Array.from({ length: 31 }, (_, i) =>
    makeFace('face-' + i, 'Người ' + String(i).padStart(2, '0')),
  );
  const ui = new KnownFacesPage(page);
  await ui.open();
  const next = ui.region.getByRole('button', { name: 'Trang sau' });
  await expect(next).toBeEnabled();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  const cards = ui.region.getByRole('heading', { level: 3 });
  const pageSize = await cards.count();
  s.faces = Array.from({ length: pageSize * 2 + 1 }, (_, i) =>
    makeFace('face-' + i, 'Người ' + String(i).padStart(2, '0')),
  );
  await ui.region.getByRole('button', { name: 'Tải lại', exact: true }).click();
  await expect(cards).toHaveCount(pageSize);
  for (let i = 0; i < 3 && (await next.isEnabled()); i++) await next.click();
  await expect(next).toBeDisabled();
  await expect(cards).toHaveCount(1);
  await expect(ui.region.getByRole('button', { name: 'Trang trước' })).toBeEnabled();
  const heading = ui.region.getByRole('heading', { level: 3 }).last();
  const name = await heading.innerText();
  await ui.requestDelete(name);
  await ui.confirmDelete();
  await expect(ui.region.getByRole('heading', { name, exact: true })).toHaveCount(0);
  await expect(cards.first()).toBeVisible();
  // The deletion notice changes available grid height, so pagination may resize.
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  const shown = await cards.allTextContents();
  expect(shown.length).toBeGreaterThan(0);
  expect(shown).toEqual(s.faces.slice(-shown.length).map((face) => face.personName));
  await expect(next).toBeDisabled();
});
test('E2E2-NF-14 đóng form hủy upload không cập nhật muộn', async ({ page, management: s }) => {
  const gate = deferRequest();
  s.gates['POST /known-faces'] = gate.promise;
  const ui = new KnownFacesPage(page);
  try {
    await ui.open();
    await ui.openCreate();
    await ui.fillIdentity('Upload hủy');
    await ui.uploadImages([asset()]);
    await ui.submitCreate();
    await expect.poll(() => requests(s, 'POST', '/known-faces').length).toBe(1);
    const [failed] = await Promise.all([
      page.waitForEvent('requestfailed', {
        predicate: (r) => r.url().endsWith('/known-faces') && r.method() === 'POST',
      }),
      ui.createForm.getByRole('button', { name: 'Hủy', exact: true }).click(),
    ]);
    expect(failed.failure()?.errorText).toContain('ERR_ABORTED');
    await expect(ui.createForm).toHaveCount(0);
  } finally {
    gate.release();
  }
  await expect(ui.region.getByRole('heading', { name: 'Upload hủy' })).toHaveCount(0);
});

for (const noCamera of [false, true]) {
  test(
    'E2E2-ZN-01 không có ' + (noCamera ? 'camera' : 'zone'),
    async ({ page, setupManagement }) => {
      const s = await setupManagement('empty');
      if (noCamera) s.cameras = [];
      const ui = new ZonesPage(page);
      await ui.open();
      await expect(
        ui.region.getByText(
          noCamera ? 'Chưa có camera để cấu hình.' : 'Camera này chưa có vùng nào.',
          { exact: true },
        ),
      ).toBeVisible();
    },
  );
}
test('E2E2-ZN-02 response camera A muộn không thay camera B', async ({ page, management: s }) => {
  s.zonesByCamera[CAMERA_B] = [{ ...makeZone(CAMERA_B, 'zone-b'), name: 'Vùng B' }];
  const gate = deferRequest();
  s.gates['GET /cameras/' + CAMERA_A + '/zones'] = gate.promise;
  const stale = page.waitForResponse((r) => r.url().includes('/cameras/' + CAMERA_A + '/zones'));
  const ui = new ZonesPage(page);
  try {
    await ui.open();
    await expect
      .poll(() => requests(s, 'GET', '/cameras/' + CAMERA_A + '/zones').length)
      .toBeGreaterThan(0);
    await ui.selectCamera('Camera nhà bếp');
    await expect(ui.region.getByRole('button', { name: /Vùng B/ })).toBeVisible();
  } finally {
    gate.release();
  }
  await (await stale).finished();
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  await expect(ui.region.getByRole('button', { name: /Cửa bếp Vùng cấm/ })).toHaveCount(0);
  await expect(ui.region.getByRole('button', { name: /Vùng B/ })).toBeVisible();
});
test('E2E2-ZN-03 ảnh lỗi rồi tải lại', async ({ page, management: s }) => {
  s.failures['GET /cameras/' + CAMERA_A + '/snapshot'] = { status: 503, message: 'Camera mất ảnh' };
  const ui = new ZonesPage(page);
  await ui.open();
  await expect(ui.region.getByText('Không thể hiển thị ảnh camera')).toBeVisible();
  await expect(ui.region.getByRole('button', { name: '+ Thêm vùng', exact: true })).toBeDisabled();
  delete s.failures['GET /cameras/' + CAMERA_A + '/snapshot'];
  await ui.region.getByRole('button', { name: 'Tải lại', exact: true }).click();
  await expect(ui.canvas).toBeVisible();
});
for (const points of [
  triangle,
  [
    [0.1, 0.1],
    [0.8, 0.1],
    [0.8, 0.8],
    [0.1, 0.8],
  ] as [number, number][],
]) {
  test('E2E2-ZN-04 tạo polygon ' + points.length + ' đỉnh', async ({ page, setupManagement }) => {
    const s = await setupManagement('empty');
    const ui = new ZonesPage(page);
    await ui.open();
    await ui.startCreate();
    await ui.drawPolygon(points);
    await ui.fillZone({ name: 'Vùng E2E' });
    await ui.save();
    await expect(ui.region.getByRole('button', { name: /Vùng E2E/ })).toBeVisible();
    const record = requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')[0];
    expect((record.body.polygon as number[][]).length).toBe(points.length);
    await page.reload();
    await ui.open();
    await expect(ui.region.getByRole('button', { name: /Vùng E2E/ })).toBeVisible();
  });
}
for (const points of [
  [],
  [[0.1, 0.1]],
  [
    [0.1, 0.1],
    [0.8, 0.1],
  ],
  [
    [0.15, 0.5],
    [0.45, 0.5],
    [0.85, 0.5],
  ],
  [
    [0.1, 0.1],
    [0.8, 0.1],
    [0.1, 0.8],
    [0.8, 0.8],
  ],
] as [number, number][][]) {
  test('E2E2-ZN-05 chặn polygon ' + JSON.stringify(points), async ({ page, setupManagement }) => {
    const s = await setupManagement('empty');
    const ui = new ZonesPage(page);
    await ui.open();
    await ui.startCreate();
    await ui.drawPolygon(points);
    await ui.fillZone({ name: 'Vùng lỗi' });
    await expect(ui.form.getByRole('button', { name: 'Lưu vùng' })).toBeDisabled();
    expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')).toHaveLength(0);
  });
}
test('E2E2-ZN-06 hoàn tác và hủy polygon', async ({ page, setupManagement }) => {
  const s = await setupManagement('empty');
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.startCreate();
  await ui.drawPolygon(triangle);
  await ui.region.getByRole('button', { name: 'Hoàn tác điểm' }).click();
  await expect(ui.region.getByText('2 đỉnh', { exact: true })).toBeVisible();
  await ui.region.getByRole('button', { name: 'Hủy', exact: true }).click();
  await expect(ui.form).toHaveCount(0);
  expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')).toHaveLength(0);
});
test('E2E2-ZN-07 tên tiếng Việt gợi ý slug, chặn slug lỗi', async ({ page, setupManagement }) => {
  const s = await setupManagement('empty');
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.startCreate();
  await ui.drawPolygon(triangle);
  await ui.fillZone({ name: 'Khu vực Bếp' });
  await expect(ui.form.getByLabel('Slug kỹ thuật')).toHaveValue('khu_vuc_bep');
  await ui.form.getByLabel('Slug kỹ thuật').fill('12 Bad');
  await ui.save();
  expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')).toHaveLength(0);
  await ui.form.getByLabel('Tên vùng').fill('   ');
  await expect(ui.form.getByRole('button', { name: 'Lưu vùng' })).toBeDisabled();
});
for (const value of [-1, 0, 300, 301]) {
  test('E2E2-ZN-08 dwell ' + value, async ({ page, setupManagement }) => {
    const s = await setupManagement('empty');
    const ui = new ZonesPage(page);
    await ui.open();
    await ui.startCreate();
    await ui.drawPolygon(triangle);
    await ui.fillZone({ name: 'Vùng dwell', minDwellSeconds: value });
    await ui.save();
    if (value < 0 || value > 300) {
      expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')).toHaveLength(0);
      await expect(ui.form).toBeVisible();
    } else {
      await expect(ui.form).toHaveCount(0);
      expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')[0].body.minDwellSeconds).toBe(
        value,
      );
    }
  });
}
for (const zoneType of ['RESTRICTED', 'REST_AREA', 'NORMAL'] as const) {
  test('E2E2-ZN-09 loại và thời gian ' + zoneType, async ({ page, setupManagement }) => {
    const s = await setupManagement('empty');
    const ui = new ZonesPage(page);
    await ui.open();
    await ui.startCreate();
    await ui.drawPolygon(triangle);
    await ui.fillZone({ name: 'Vùng giờ', zoneType, activeFrom: '06:00', activeTo: '22:00' });
    await ui.save();
    await expect(ui.form).toHaveCount(0);
    expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')[0].body).toMatchObject({
      zoneType,
      activeFrom: '06:00',
      activeTo: '22:00',
    });
  });
}
test('E2E2-ZN-10 sửa không mất polygon, slug readonly', async ({ page, management: s }) => {
  const original = structuredClone(s.zonesByCamera[CAMERA_A][0].polygon);
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.openEdit('Cửa bếp');
  await expect(ui.form.getByLabel('Slug kỹ thuật')).toHaveJSProperty('readOnly', true);
  await ui.fillZone({ name: 'Cửa sửa', isEnabled: false });
  await ui.save();
  await expect(ui.form).toHaveCount(0);
  expect(requests(s, 'PATCH', '/zones/zone-01')[0].body).toMatchObject({
    name: 'Cửa sửa',
    polygon: original,
    isEnabled: false,
  });
});
test('E2E2-ZN-11 đổi camera hủy hoặc bỏ draft', async ({ page, management: s }) => {
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.startCreate();
  await ui.form.getByLabel('Tên vùng').fill('Chưa lưu');
  page.once('dialog', (dialog) => dialog.dismiss());
  await ui.selectCamera('Camera nhà bếp');
  await expect(ui.form.getByLabel('Tên vùng')).toHaveValue('Chưa lưu');
  page.once('dialog', (dialog) => dialog.accept());
  await ui.selectCamera('Camera nhà bếp');
  await expect(ui.form).toHaveCount(0);
  expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')).toHaveLength(0);
});
test('E2E2-ZN-12 hủy và xác nhận xóa', async ({ page, management: s }) => {
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.requestDelete('Cửa bếp');
  await page.getByRole('dialog').getByRole('button', { name: 'Giữ lại' }).click();
  expect(requests(s, 'DELETE', '/zones/zone-01')).toHaveLength(0);
  await ui.form.getByRole('button', { name: 'Xóa vùng' }).click();
  await ui.confirmDelete();
  await expect(ui.region.getByRole('button', { name: /Cửa bếp Vùng cấm/ })).toHaveCount(0);
  expect(s.zonesByCamera[CAMERA_A]).toHaveLength(0);
});
test('E2E2-ZN-13 lỗi lưu giữ draft để thử lại', async ({ page, management: s }) => {
  s.failures['PATCH /zones/zone-01'] = { status: 409, message: 'Slug trùng', once: true };
  const ui = new ZonesPage(page);
  await ui.open();
  await ui.openEdit('Cửa bếp');
  await ui.fillZone({ name: 'Giữ draft' });
  await ui.save();
  await expect(ui.region.getByRole('alert')).toContainText('Slug trùng');
  await expect(ui.form.getByLabel('Tên vùng')).toHaveValue('Giữ draft');
  await ui.save();
  await expect(ui.form).toHaveCount(0);
});
for (const [status, label] of [
  ['PENDING', 'Đang đồng bộ'],
  ['SYNCED', 'Đã đồng bộ'],
  ['FAILED', 'Đồng bộ thất bại'],
] as const) {
  test('E2E2-ZN-14 trạng thái ' + status, async ({ page, management: s }) => {
    s.cameras[0].frigateSync.status = status;
    const ui = new ZonesPage(page);
    await ui.open();
    await expect(ui.region.getByText(label, { exact: true })).toBeVisible();
    if (status === 'FAILED') {
      await ui.region.getByRole('button', { name: 'Thử lại', exact: true }).click();
      await expect(ui.region.getByText('Đã đồng bộ', { exact: true })).toBeVisible();
      expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/frigate-sync/retry')).toHaveLength(1);
    }
  });
}
test('E2E2-ZN-15 lưu chậm một mutation', async ({ page, setupManagement }) => {
  const s = await setupManagement('empty');
  const gate = deferRequest();
  s.gates['POST /cameras/' + CAMERA_A + '/zones'] = gate.promise;
  const ui = new ZonesPage(page);
  try {
    await ui.open();
    await ui.startCreate();
    await ui.drawPolygon(triangle);
    await ui.fillZone({ name: 'Lưu chậm' });
    await ui.save();
    await expect(ui.form.getByRole('button', { name: 'Đang lưu…' })).toBeDisabled();
  } finally {
    gate.release();
  }
  await expect(ui.form).toHaveCount(0);
  expect(requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')).toHaveLength(1);
});
for (const width of [1440, 390]) {
  test('E2E2-ZN-16 tọa độ tương đối viewport ' + width, async ({ page, setupManagement }) => {
    await page.setViewportSize({ width, height: 900 });
    const s = await setupManagement('empty');
    const ui = new ZonesPage(page);
    await ui.open();
    await ui.startCreate();
    await ui.drawPolygon(triangle);
    await ui.fillZone({ name: 'Tọa độ' });
    await ui.save();
    await expect(ui.form).toHaveCount(0);
    const points = requests(s, 'POST', '/cameras/' + CAMERA_A + '/zones')[0].body
      .polygon as number[][];
    points.forEach((point, i) => point.forEach((v, j) => expect(v).toBeCloseTo(triangle[i][j], 2)));
  });
}
