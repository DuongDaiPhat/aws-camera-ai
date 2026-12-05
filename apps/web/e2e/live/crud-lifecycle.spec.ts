import { test, expect, type Page, type APIResponse, type Route } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import type { components } from '@cam/contracts';
import { KnownFacesPage } from '../pages/known-faces.page';
import { ZonesPage } from '../pages/zones.page';
import { HouseholdPage } from '../pages/household.page';
import { SettingsPage } from '../pages/settings.page';
import { existsSync } from 'node:fs';

type Schema = components['schemas'];
test.describe.configure({ mode: 'default' });
test.setTimeout(120_000);
function env(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error('BLOCKED_ENV: missing ' + key);
  return value;
}
function prefix() {
  return 'e2e2_' + randomUUID().replaceAll('-', '');
}
function urlFor(path: string) {
  return new URL(env('E2E_API_BASE_URL').replace(/\/$/, '') + path).href;
}
async function api(page: Page, method: string, path: string, data?: unknown): Promise<APIResponse> {
  const token = await page.evaluate(() => sessionStorage.getItem('camerai_access_token'));
  if (!token) throw new Error('BLOCKED_ENV: real access token not available');
  const response = await page.request.fetch(urlFor(path), {
    method,
    headers: { Authorization: 'Bearer ' + token },
    ...(data === undefined ? {} : { data }),
  });
  return response;
}
async function read<T>(page: Page, path: string): Promise<T> {
  const response = await api(page, 'GET', path);
  expect(response.ok(), 'GET ' + path + ' status ' + response.status()).toBe(true);
  return response.json() as Promise<T>;
}
async function removeOwned(page: Page, path: string): Promise<void> {
  const response = await api(page, 'DELETE', path);
  if (!response.ok() && response.status() !== 404)
    throw new Error('Cleanup failed: ' + path + ' HTTP ' + response.status());
}
async function mutation(
  page: Page,
  method: string,
  path: string,
  action: () => Promise<void>,
  version?: number,
) {
  const target = urlFor(path),
    blocked: string[] = [];
  // Valid traffic continues to the real backend. This guard never supplies a fake response.
  const guard = async (route: Route) => {
    const request = route.request(),
      verb = request.method(),
      url = new URL(request.url());
    if (
      ['GET', 'HEAD', 'OPTIONS'].includes(verb) ||
      (verb === 'POST' && request.url() === urlFor('/auth/refresh'))
    ) {
      await route.continue();
      return;
    }
    if (
      verb === method &&
      request.url() === target &&
      (version === undefined || request.postDataJSON()?.expectedVersion === version)
    ) {
      await route.continue();
      return;
    }
    blocked.push(verb + ' ' + url.origin + url.pathname);
    await route.abort('blockedbyclient');
  };
  await page.route('**/*', guard);
  try {
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.url() === target && r.request().method() === method),
      action(),
    ]);
    expect(response.ok(), method + ' ' + path + ' HTTP ' + response.status()).toBe(true);
    return response;
  } finally {
    await page.unroute('**/*', guard);
    expect(blocked, 'Unexpected live write or stale version was blocked before dispatch').toEqual(
      [],
    );
  }
}
type RuleValues = Pick<
  Schema['EscalationRule'],
  'tLow' | 'tHigh' | 'tWaitSeconds' | 'highWaitSeconds'
>;
async function restoreRule(
  page: Page,
  original: Schema['EscalationRule'],
  intended: RuleValues,
  observedVersion?: number,
) {
  const rules = await read<{ data: Schema['EscalationRule'][] }>(
    page,
    '/household/escalation-rules',
  );
  const current = rules.data.find((r) => r.eventType === original.eventType)!;
  if (current.version === original.version) {
    expect(current).toMatchObject({
      tLow: original.tLow,
      tHigh: original.tHigh,
      tWaitSeconds: original.tWaitSeconds,
      highWaitSeconds: original.highWaitSeconds ?? null,
    });
    return;
  }
  const nextVersion = (original.version ?? 1) + 1;
  expect(current.version, 'Cleanup conflict: unrelated version; do not overwrite').toBe(
    nextVersion,
  );
  expect(current, 'Cleanup conflict: values differ from this run').toMatchObject(intended);
  if (observedVersion !== undefined) expect(observedVersion).toBe(nextVersion);
  const restored = await api(page, 'PUT', '/household/escalation-rules/' + original.eventType, {
    tLow: original.tLow,
    tHigh: original.tHigh,
    tWaitSeconds: original.tWaitSeconds,
    highWaitSeconds: original.highWaitSeconds ?? null,
    expectedVersion: current.version,
  });
  expect(restored.ok(), 'Rule restoration must succeed').toBe(true);
  const after = await read<{ data: Schema['EscalationRule'][] }>(
    page,
    '/household/escalation-rules',
  );
  expect(after.data.find((r) => r.eventType === original.eventType)).toMatchObject({
    tLow: original.tLow,
    tHigh: original.tHigh,
    tWaitSeconds: original.tWaitSeconds,
    highWaitSeconds: original.highWaitSeconds ?? null,
  });
}
async function cleanupCreated(
  page: Page,
  id: string | undefined,
  name: string,
  list: () => Promise<{ id: string; name: string }[]>,
  path: (id: string) => string,
) {
  const matches = (await list()).filter((row) =>
    id ? row.id === id : row.name === name || row.name === name + '_edited',
  );
  expect(
    matches.length,
    'Cleanup must identify at most one run-owned resource',
  ).toBeLessThanOrEqual(1);
  if (!matches.length) return;
  const resourceId = matches[0].id;
  await removeOwned(page, path(resourceId));
  await expect
    .poll(async () => (await list()).some((row) => row.id === resourceId), { timeout: 60_000 })
    .toBe(false);
}
test.beforeEach(async ({ page }) => {
  const missing = [
    'E2E_BASE_URL',
    'E2E_API_BASE_URL',
    'E2E_CAREGIVER_EMAIL',
    'E2E_CAREGIVER_PASSWORD',
    'E2E_TEST_OWNER_ID',
  ].filter((key) => !process.env[key]);
  if (missing.length) throw new Error('BLOCKED_ENV: missing ' + missing.join(', '));
  env('E2E_BASE_URL');
  env('E2E_API_BASE_URL');
  const email = env('E2E_CAREGIVER_EMAIL'),
    password = env('E2E_CAREGIVER_PASSWORD');
  const ownerId = env('E2E_TEST_OWNER_ID');
  const configRequest = page.waitForRequest((request) =>
    new URL(request.url()).pathname.endsWith('/auth/config'),
  );
  await page.goto('/login');
  expect((await configRequest).url(), 'Browser API base must match the cleanup API').toBe(
    urlFor('/auth/config'),
  );
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Mật khẩu', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page).toHaveURL(/\/$/);
  const me = await read<Schema['User']>(page, '/auth/me');
  expect(me.role).toBe('CAREGIVER');
  expect(me.id, 'Use only the dedicated test household owner').toBe(ownerId);
  const household = await read<Schema['HouseholdSnapshot']>(page, '/household');
  expect(household.ownerId, 'Effective household must match the dedicated test owner').toBe(
    ownerId,
  );
});

test('E2E2-LV-01 người quen create read update delete thật', async ({ page }) => {
  const image = env('E2E_KNOWN_FACE_IMAGE_PATH');
  if (!existsSync(image)) throw new Error('BLOCKED_ENV: E2E_KNOWN_FACE_IMAGE_PATH does not exist');
  const ui = new KnownFacesPage(page),
    name = prefix();
  let id: string | undefined;
  try {
    await ui.open();
    await ui.openCreate();
    await ui.fillIdentity(name);
    await ui.uploadImages([image]);
    const created = await mutation(page, 'POST', '/known-faces', () => ui.submitCreate());
    id = ((await created.json()) as Schema['KnownFace']).id;
    await expect(ui.region.getByRole('heading', { name, exact: true })).toBeVisible();
    expect(
      (await read<{ data: Schema['KnownFace'][] }>(page, '/known-faces')).data.find(
        (f) => f.id === id,
      )?.personName,
    ).toBe(name);
    await ui.openEdit(name);
    await ui.fillIdentity(name + '_edited');
    await mutation(page, 'PATCH', '/known-faces/' + id, () => ui.saveEdit());
    expect(
      (await read<{ data: Schema['KnownFace'][] }>(page, '/known-faces')).data.find(
        (f) => f.id === id,
      )?.personName,
    ).toBe(name + '_edited');
    await ui.requestDelete(name + '_edited');
    await mutation(page, 'DELETE', '/known-faces/' + id, () => ui.confirmDelete());
    await expect
      .poll(
        async () =>
          (await read<{ data: Schema['KnownFace'][] }>(page, '/known-faces')).data.some(
            (f) => f.id === id,
          ),
        { timeout: 60_000 },
      )
      .toBe(false);
    // List exclusion proves deletion from the application. Provider completion needs its own status evidence.
  } finally {
    await cleanupCreated(
      page,
      id,
      name,
      async () =>
        (await read<{ data: Schema['KnownFace'][] }>(page, '/known-faces')).data.map((face) => ({
          id: face.id,
          name: face.personName,
        })),
      (id) => '/known-faces/' + id,
    );
  }
});
test('E2E2-LV-02 zone create read update delete thật', async ({ page }) => {
  const cameraId = env('E2E_TEST_CAMERA_ID'),
    name = prefix();
  const cameras = (await read<{ data: Schema['Camera'][] }>(page, '/cameras')).data;
  const camera = cameras.find((c) => c.id === cameraId);
  if (!camera || cameras.filter((c) => c.name === camera.name).length !== 1)
    throw new Error('BLOCKED_ENV: test camera missing or name ambiguous');
  const ui = new ZonesPage(page);
  let id: string | undefined;
  try {
    await ui.open();
    await ui.selectCamera(camera.name);
    await ui.startCreate();
    await ui.drawPolygon([
      [0.1, 0.1],
      [0.85, 0.1],
      [0.5, 0.85],
    ]);
    await ui.fillZone({ name, slug: name });
    const response = await mutation(page, 'POST', '/cameras/' + cameraId + '/zones', () =>
      ui.save(),
    );
    id = ((await response.json()) as Schema['Zone']).id;
    const data = () => read<{ data: Schema['Zone'][] }>(page, '/cameras/' + cameraId + '/zones');
    const original = (await data()).data.find((z) => z.id === id)!;
    expect(original.polygon).toHaveLength(3);
    await ui.openEdit(name);
    await ui.fillZone({ name: name + '_edited', isEnabled: false });
    await mutation(page, 'PATCH', '/zones/' + id, () => ui.save());
    expect((await data()).data.find((z) => z.id === id)).toMatchObject({
      name: name + '_edited',
      isEnabled: false,
      polygon: original.polygon,
    });
    const latest = (await read<{ data: Schema['Camera'][] }>(page, '/cameras')).data.find(
      (c) => c.id === cameraId,
    )!;
    await test.info().attach('frigate-sync-state', {
      body: JSON.stringify({ cameraId, status: latest.frigateSync.status }),
      contentType: 'application/json',
    });
    await ui.requestDelete(name + '_edited');
    await mutation(page, 'DELETE', '/zones/' + id, () => ui.confirmDelete());
    await expect.poll(async () => (await data()).data.some((z) => z.id === id)).toBe(false);
  } finally {
    await cleanupCreated(
      page,
      id,
      name,
      async () =>
        (await read<{ data: Schema['Zone'][] }>(page, '/cameras/' + cameraId + '/zones')).data,
      (id) => '/zones/' + id,
    );
  }
});
test('E2E2-LV-03 escalation thật và phục hồi version an toàn', async ({ page }) => {
  expect(
    env('E2E_HOUSEHOLD_RULE_OVERRIDE_READY'),
    'Pre-provision a household override to preserve inheritance',
  ).toBe('1');
  const list = () =>
    read<{ data: Schema['EscalationRule'][] }>(page, '/household/escalation-rules');
  const ui = new SettingsPage(page);
  const snapshot = page.waitForResponse(
    (r) => r.url() === urlFor('/household/escalation-rules') && r.request().method() === 'GET',
  );
  await ui.open();
  const original = (
    (await (await snapshot).json()) as { data: Schema['EscalationRule'][] }
  ).data.find((r) => r.eventType === 'FALL_DETECTED');
  if (!original) throw new Error('BLOCKED_ENV: FALL_DETECTED household rule missing');
  const route = '/household/escalation-rules/FALL_DETECTED';
  let observedVersion: number | undefined;
  let attempted = false;
  const wait = original.tWaitSeconds === 120 ? 60 : 120;
  const intended: RuleValues = {
    tLow: original.tLow,
    tHigh: original.tHigh,
    tWaitSeconds: wait,
    highWaitSeconds:
      !original.skipLoggedOnly &&
      typeof original.tLow === 'number' &&
      typeof original.tHigh === 'number'
        ? 0
        : null,
  };
  try {
    await ui.openRule('FALL_DETECTED');
    await ui
      .rule('FALL_DETECTED')
      .getByLabel('Thời gian cơ sở (T_wait)', { exact: true })
      .fill(String(wait));
    const high = ui.rule('FALL_DETECTED').getByLabel(/Nhánh khẩn cấp/);
    if (await high.count()) await high.fill('0');
    attempted = true;
    const response = await mutation(
      page,
      'PUT',
      route,
      () => ui.saveRule('FALL_DETECTED'),
      original.version ?? 1,
    );
    observedVersion = ((await response.json()) as Schema['EscalationRule']).version;
    expect(observedVersion).toBe((original.version ?? 1) + 1);
    await page.reload();
    await ui.open();
    await ui.openRule('FALL_DETECTED');
    await expect(
      ui.rule('FALL_DETECTED').getByLabel('Thời gian cơ sở (T_wait)', { exact: true }),
    ).toHaveValue(String(wait));
    expect((await list()).data.find((r) => r.eventType === original.eventType)?.tWaitSeconds).toBe(
      wait,
    );
  } finally {
    if (attempted) await restoreRule(page, original, intended, observedVersion);
  }
});
test('E2E2-LV-04 lịch disabled create read update delete thật', async ({ page }) => {
  const residentUserId = env('E2E_RESIDENT_USER_ID');
  const faces = await read<{ data: Schema['KnownFace'][] }>(page, '/known-faces');
  if (!faces.data.some((f) => f.linkedUserId === residentUserId))
    throw new Error('BLOCKED_ENV: resident needs an existing linked known face');
  const ui = new HouseholdPage(page),
    name = prefix();
  let id: string | undefined;
  try {
    await ui.openWellness();
    const created = await mutation(page, 'POST', '/wellness-schedules', () =>
      ui.saveSchedule({
        residentUserId,
        name,
        checkAt: '08:00',
        timezone: 'Asia/Ho_Chi_Minh',
        daysOfWeek: [1, 3, 5],
        lookbackHours: 6,
        graceSeconds: 300,
        cameraIds: [],
        isEnabled: false,
      }),
    );
    id = ((await created.json()) as Schema['WellnessSchedule']).id;
    const data = () => read<{ data: Schema['WellnessSchedule'][] }>(page, '/wellness-schedules');
    expect((await data()).data.find((s) => s.id === id)).toMatchObject({
      isEnabled: false,
      residentUserId,
    });
    const row = page
      .getByRole('article')
      .filter({ has: page.getByRole('heading', { name, exact: true }) });
    await row.getByRole('button', { name: 'Sửa', exact: true }).click();
    await ui.wellnessForm.getByLabel('Tên lịch').fill(name + '_edited');
    await mutation(page, 'PATCH', '/wellness-schedules/' + id, () =>
      ui.wellnessForm.getByRole('button', { name: 'Lưu lịch' }).click(),
    );
    expect((await data()).data.find((s) => s.id === id)?.name).toBe(name + '_edited');
    await mutation(page, 'DELETE', '/wellness-schedules/' + id, () =>
      page
        .getByRole('article')
        .filter({ hasText: name + '_edited' })
        .getByRole('button', { name: 'Xóa', exact: true })
        .click(),
    );
    expect((await data()).data.some((s) => s.id === id)).toBe(false);
  } finally {
    await cleanupCreated(
      page,
      id,
      name,
      async () =>
        (await read<{ data: Schema['WellnessSchedule'][] }>(page, '/wellness-schedules')).data.map(
          (schedule) => ({ id: schedule.id, name: schedule.name ?? '' }),
        ),
      (id) => '/wellness-schedules/' + id,
    );
  }
});
test('E2E2-LV-05 liên hệ mới create read update delete thật', async ({ page }) => {
  const data = () => read<Schema['HouseholdSnapshot']>(page, '/household');
  const contacts = (await data()).contacts;
  const priority = [1, 2, 3].find(
    (priority) => !contacts.some((contact) => contact.priority === priority),
  );
  if (priority === undefined)
    throw new Error('BLOCKED_ENV: dedicated test household needs one free contact slot');
  const ui = new HouseholdPage(page),
    name = prefix();
  let id: string | undefined;
  try {
    await ui.open();
    await ui.openContact();
    const response = await mutation(page, 'POST', '/household/contacts', () =>
      ui.saveContact({ name, phone: '0901234567', priority, isEnabled: false }),
    );
    id = ((await response.json()) as Schema['HouseholdContact']).id;
    expect((await data()).contacts.find((c) => c.id === id)).toMatchObject({
      name,
      isEnabled: false,
    });
    await ui.openContact(name);
    await mutation(page, 'PUT', '/household/contacts/' + id, () =>
      ui.saveContact({
        name: name + '_edited',
        phone: '0901234567',
        priority,
        isEnabled: false,
      }),
    );
    expect((await data()).contacts.find((c) => c.id === id)?.name).toBe(name + '_edited');
    await ui.region
      .locator('div')
      .filter({ has: page.locator('strong').filter({ hasText: name + '_edited' }) })
      .filter({ has: page.getByRole('button', { name: 'Xóa', exact: true }) })
      .last()
      .getByRole('button', { name: 'Xóa', exact: true })
      .click();
    await mutation(page, 'DELETE', '/household/contacts/' + id, () =>
      ui.region.getByRole('button', { name: 'Xác nhận xóa' }).click(),
    );
    expect((await data()).contacts.some((c) => c.id === id)).toBe(false);
  } finally {
    await cleanupCreated(
      page,
      id,
      name,
      async () => (await data()).contacts,
      (id) => '/household/contacts/' + id,
    );
  }
});
