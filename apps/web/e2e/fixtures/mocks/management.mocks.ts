import { test as base, expect, type Page, type Route } from '@playwright/test';
import type { components } from '@cam/contracts';
import { fulfillJson, installApiMocks, type MockRouteHandler } from '../api-mock.fixture';
import { MOCK_USERS, seedMockSession, type E2ERole } from '../auth.fixture';

type Schema = components['schemas'];
export const NOW = '2026-12-05T02:00:00.000Z';
export const CAMERA_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
export const CAMERA_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
export const VIEWER_ID = MOCK_USERS.VIEWER.id;
export const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6VQAAAABJRU5ErkJggg==';
const imageUrl = 'data:image/png;base64,' + PNG;

export interface RecordedRequest {
  method: string;
  path: string;
  query: string;
  body: Record<string, unknown>;
  files: string[];
  fileParts: { field: string; name: string; mime: string }[];
}
export interface ManagementState {
  user: typeof MOCK_USERS.CAREGIVER;
  faces: Schema['KnownFace'][];
  cameras: Schema['Camera'][];
  zonesByCamera: Record<string, Schema['Zone'][]>;
  household: Schema['HouseholdSnapshot'];
  schedules: Schema['WellnessSchedule'][];
  checks: Schema['WellnessCheck'][];
  account: Schema['AccountSettings'];
  telegramGroup: {
    linked: boolean;
    groupTitle: string | null;
    linkedAt: string | null;
    groupAlertsEnabled: boolean;
  };
  email: Schema['EmailAlertSettings'] & {
    pendingEmail?: string | null;
    pendingConfirmationSent?: boolean;
  };
  phone: Schema['PhoneAlertSettings'];
  aiModules: Schema['HouseholdAiModulesSettings'];
  rules: Schema['EscalationRule'][];
  requests: RecordedRequest[];
  failures: Record<string, { status: number; message: string; details?: unknown; once?: boolean }>;
  gates: Partial<Record<string, Promise<void>>>;
  deepLink: boolean;
  qrLifetimeMs: number;
  qrNowMs?: number;
  deleteRecognitionStatus?: 'READY' | 'SYNC_PENDING';
  unknown: string[];
  expectedConsole: Set<string>;
}

export function makeFace(id = 'face-01', personName = 'Bà Lan'): Schema['KnownFace'] {
  return {
    id,
    personName,
    relationship: 'Bà',
    provider: 'REKOGNITION',
    recognitionStatus: 'READY',
    linkedUserId: VIEWER_ID,
    sourceImageCount: 1,
    isActive: true,
    createdAt: NOW,
  };
}
export function makeZone(cameraId = CAMERA_A, id = 'zone-01'): Schema['Zone'] {
  return {
    id,
    cameraId,
    name: 'Cửa bếp',
    slug: 'cua_bep',
    zoneType: 'RESTRICTED',
    polygon: [
      [0.1, 0.1],
      [0.8, 0.1],
      [0.5, 0.8],
    ],
    minDwellSeconds: 2,
    activeFrom: null,
    activeTo: null,
    isEnabled: true,
  };
}
export function makeCamera(id = CAMERA_A, name = 'Camera phòng khách'): Schema['Camera'] {
  return {
    id,
    name,
    deviceId: 'device-test',
    slug: id === CAMERA_A ? 'living_room' : 'kitchen',
    isEnabled: true,
    runtimeStatus: 'ONLINE',
    sourceType: 'RTSP',
    rtspUrl: null,
    source: { type: 'RTSP', isPublishing: false, requiresBrowserPublisher: false },
    frigateSync: { status: 'SYNCED', configVersion: 1, appliedVersion: 1 },
    frigateSettings: {
      detectWidth: 1280,
      detectHeight: 720,
      detectFps: 5,
      minInitializedFrames: 2,
      maxDisappearedFrames: 25,
      personMinScore: 0.5,
      personThreshold: 0.7,
      personMinArea: 1000,
      snapshotsEnabled: true,
      snapshotBoundingBox: true,
      recordingEnabled: true,
      detectionRetentionDays: 7,
    },
    debugCapabilities: { personBoundary: false, zoneBoundary: true },
    createdAt: NOW,
  };
}
export function makeSchedule(id = 'schedule-01'): Schema['WellnessSchedule'] {
  return {
    id,
    name: 'Buổi sáng',
    residentUserId: VIEWER_ID,
    checkAt: '08:00',
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    timezone: 'Asia/Ho_Chi_Minh',
    lookbackHours: 6,
    graceSeconds: 300,
    cameraIds: [],
    isEnabled: false,
  };
}
export function makeCheck(index = 1): Schema['WellnessCheck'] {
  return {
    id: 'check-' + index,
    scheduleId: 'schedule-01',
    residentUserId: VIEWER_ID,
    scheduledFor: NOW,
    localDate: '2026-12-05',
    status: 'ALERT_CREATED',
    presenceState: 'HOME',
    lookbackStartedAt: '2026-12-04T20:00:00.000Z',
    lookbackEndedAt: NOW,
    graceSeconds: 300,
    eventId: 'event-' + index,
    eventStatus: 'NOTIFIED',
    requestSentAt: NOW,
    confirmationDeadlineAt: '2026-12-05T02:05:00.000Z',
  };
}
export function deferRequest() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

// Explicit verb contracts keep a wrong client method from receiving a successful mock.
const verbs: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^\/auth\/(config|me)$/, ['GET']],
  [/^\/auth\/(refresh|logout|telegram\/link)$/, ['POST']],
  [/^\/events(?:\/stats)?$/, ['GET']],
  [/^\/cameras$/, ['GET']],
  [/^\/cameras\/[^/]+\/(snapshot|debug-stream|live-metadata)$/, ['GET']],
  [/^\/cameras\/[^/]+\/stream-token$/, ['POST']],
  [/^\/cameras\/[^/]+\/zones$/, ['GET', 'POST']],
  [/^\/cameras\/[^/]+\/frigate-sync\/retry$/, ['POST']],
  [/^\/(known-faces|wellness-schedules)$/, ['GET', 'POST']],
  [/^\/(known-faces|zones|wellness-schedules)\/[^/]+$/, ['PATCH', 'DELETE']],
  [/^\/household$/, ['GET']],
  [/^\/household\/settings$/, ['PUT']],
  [/^\/household\/ai-modules$/, ['GET', 'PUT']],
  [/^\/household\/(members|contacts)$/, ['POST']],
  [/^\/household\/members\/[^/]+$/, ['DELETE']],
  [/^\/household\/members\/[^/]+\/cameras$/, ['PUT']],
  [/^\/household\/contacts\/[^/]+$/, ['PUT', 'DELETE']],
  [/^\/account$/, ['GET']],
  [/^\/account\/profile$/, ['PATCH']],
  [/^\/account\/preferences$/, ['PUT']],
  [/^\/account\/password$/, ['POST']],
  [/^\/account\/alert-delivery\/(phone|email)$/, ['GET', 'PUT']],
  [/^\/household\/telegram\/group$/, ['GET']],
  [/^\/household\/telegram\/group-link$/, ['POST', 'DELETE']],
  [/^\/household\/telegram\/members\/[^/]+\/link$/, ['POST']],
  [/^\/household\/escalation-rules$/, ['GET']],
  [/^\/household\/escalation-rules\/[^/]+$/, ['PUT']],
  [/^\/wellness-checks$/, ['GET']],
];

export function createManagementMocks(scenario: 'ready' | 'empty' | 'unlinked' = 'ready') {
  const user = { ...MOCK_USERS.CAREGIVER };
  const cameras = [makeCamera(), makeCamera(CAMERA_B, 'Camera nhà bếp')];
  const flags = { m1Face: true, m2aFall: true, m3Fire: true, m4Zone: true, m5Wellness: true };
  const state: ManagementState = {
    user,
    cameras,
    faces: scenario === 'empty' ? [] : [makeFace()],
    zonesByCamera: { [CAMERA_A]: scenario === 'empty' ? [] : [makeZone()], [CAMERA_B]: [] },
    household: {
      ownerId: user.id,
      authProvider: 'jwt',
      cameras: cameras.map((c) => ({
        id: c.id,
        name: c.name,
        isEnabled: c.isEnabled,
        recordingEnabled: true,
      })),
      members: [
        { ...user, telegramLinked: true, grants: [] },
        { ...MOCK_USERS.VIEWER, telegramLinked: true, grants: [] },
      ],
      contacts: [],
      settings: { retentionDays: 7, storageQuotaGb: 50 },
      storage: { alertMediaBytes: '0' },
    },
    schedules: [],
    checks: [],
    account: {
      ...user,
      phone: null,
      telegramLinked: false,
      authProvider: 'jwt',
      inAppAlerts: true,
      soundAlerts: true,
      telegramAlerts: true,
    },
    telegramGroup: { linked: false, groupTitle: null, linkedAt: null, groupAlertsEnabled: true },
    email: {
      available: true,
      accountEmail: user.email,
      email: user.email,
      enabled: false,
      status: 'OFF',
      confirmationSent: false,
    },
    phone: {
      smsAvailable: false,
      callAvailable: false,
      smsEnabled: false,
      callEnabled: false,
      accountPhone: null,
      phone: null,
      status: 'OFF',
    },
    aiModules: { ...flags, availability: { ...flags }, updatedAt: NOW },
    rules: [
      {
        eventType: 'FALL_DETECTED',
        displayName: 'Té ngã',
        priority: 'P1',
        tLow: 0.4,
        tHigh: 0.8,
        tWaitSeconds: 60,
        highWaitSeconds: 15,
        version: 1,
        isEnabled: true,
      },
      {
        eventType: 'FIRE_SMOKE_DETECTED',
        displayName: 'Cháy và khói',
        priority: 'P0',
        tLow: 0,
        tHigh: 0,
        tWaitSeconds: 30,
        highWaitSeconds: null,
        skipLoggedOnly: true,
        version: 1,
        isEnabled: true,
      },
      {
        eventType: 'WELLNESS_TIMEOUT',
        displayName: 'Kiểm tra an toàn',
        priority: 'P1',
        tLow: null,
        tHigh: null,
        tWaitSeconds: 300,
        highWaitSeconds: null,
        version: 1,
        isEnabled: true,
      },
      {
        eventType: 'PERSON_DETECTED',
        displayName: 'Nội bộ',
        priority: 'P3',
        tLow: 0.5,
        tHigh: 0.9,
        tWaitSeconds: 60,
        highWaitSeconds: 10,
        version: 1,
        isEnabled: true,
      },
    ],
    failures: {},
    gates: {},
    requests: [],
    deepLink: true,
    qrLifetimeMs: 60_000,
    unknown: [],
    expectedConsole: new Set(),
  };
  if (scenario === 'unlinked')
    state.faces.forEach((face) => {
      face.linkedUserId = null;
    });
  let sequence = 1;
  const handler: MockRouteHandler = async ({ route, method, path, url }) => {
    const request = route.request();
    const body: Record<string, unknown> = {};
    const files: string[] = [];
    const fileParts: RecordedRequest['fileParts'] = [];
    if (request.headers()['content-type']?.includes('multipart/form-data')) {
      const bytes = request.postDataBuffer();
      const form = await new Response(bytes ? new Uint8Array(bytes).buffer : null, {
        headers: { 'content-type': request.headers()['content-type'] },
      }).formData();
      for (const [key, value] of form) {
        if (typeof value === 'string') body[key] = value;
        else {
          files.push(value.name);
          fileParts.push({ field: key, name: value.name, mime: value.type });
        }
      }
    } else if (request.postData()) Object.assign(body, request.postDataJSON());
    state.requests.push({ method, path, query: url.search, body, files, fileParts });
    const key = method + ' ' + path;
    if (!verbs.some(([pattern, methods]) => pattern.test(path) && methods.includes(method))) {
      state.unknown.push(key);
      return fulfillJson(route, { message: 'Unhandled E2E verb/path: ' + key }, 501);
    }
    const gate = state.gates[key + url.search] ?? state.gates[key];
    if (gate) await gate;
    const failure = state.failures[key];
    if (failure) {
      if (failure.once) delete state.failures[key];
      state.expectedConsole.add(request.url());
      return fulfillJson(
        route,
        { error: { code: 'E2E_EXPECTED', message: failure.message, details: failure.details } },
        failure.status,
      );
    }
    if (path === '/auth/config')
      return fulfillJson(route, { provider: state.account.authProvider });
    if (path === '/auth/me') return fulfillJson(route, state.user);
    if (path === '/auth/refresh')
      return fulfillJson(route, { accessToken: 'e2e-management-token' });
    if (path === '/auth/logout') {
      await route.fulfill({ status: 204 });
      return true;
    }
    if (path === '/events/stats')
      return fulfillJson(route, {
        cameraTotalCount: state.cameras.length,
        cameraOnlineCount: state.cameras.filter((c) => c.isEnabled).length,
        totalEvents: 0,
        personDetectedCount: 0,
        pendingCount: 0,
        windowHours: 24,
        latestPendingEvent: null,
      });
    if (path === '/events')
      return fulfillJson(route, { data: [], meta: { total: 0, page: 1, pageSize: 20 } });
    if (path === '/cameras')
      return fulfillJson(route, {
        data: state.cameras.filter(
          (c) => url.searchParams.get('isEnabled') !== 'true' || c.isEnabled,
        ),
      });
    const cameraPath =
      /^\/cameras\/([^/]+)\/(snapshot|zones|frigate-sync\/retry|stream-token|live-metadata|debug-stream)$/.exec(
        path,
      );
    if (cameraPath) {
      const [, cameraId, action] = cameraPath;
      if (action === 'debug-stream')
        return fulfillJson(route, {
          cameraId,
          streamUrl: imageUrl,
          snapshotUrl: imageUrl,
          detections: [],
          activeZones: [],
          detectionFrames: [],
        });
      if (action === 'snapshot')
        return fulfillJson(route, {
          cameraId,
          url: imageUrl,
          width: 1280,
          height: 720,
          capturedAt: NOW,
          expiresAt: '2099-01-01T00:00:00.000Z',
        });
      if (action === 'live-metadata') return fulfillJson(route, { frames: [] });
      if (action === 'stream-token')
        return fulfillJson(route, {
          token: 'e2e-read',
          expiresAt: '2099-01-01T00:00:00Z',
          whepUrl: '/e2e-no-stream',
        });
      if (action === 'frigate-sync/retry') {
        const camera = state.cameras.find((c) => c.id === cameraId)!;
        camera.frigateSync.status = 'SYNCED';
        return fulfillJson(route, { cameraId, configVersion: 1, syncStatus: 'SYNCED' });
      }
      if (method === 'GET')
        return fulfillJson(route, { data: state.zonesByCamera[cameraId] ?? [] });
      const zone = { ...makeZone(cameraId, 'zone-new-' + sequence++), ...body } as Schema['Zone'];
      (state.zonesByCamera[cameraId] ??= []).push(zone);
      return fulfillJson(route, zone, 201);
    }
    if (path === '/known-faces' && method === 'GET')
      return fulfillJson(route, { data: state.faces });
    if (path === '/known-faces' && method === 'POST') {
      const face = {
        ...makeFace('face-new-' + sequence++, String(body.personName)),
        relationship: body.relationship ?? null,
        linkedUserId: body.linkedUserId ?? null,
        sourceImageCount: files.length,
      } as Schema['KnownFace'];
      state.faces.push(face);
      return fulfillJson(route, face, 201);
    }
    const faceMatch = /^\/known-faces\/([^/]+)$/.exec(path);
    if (faceMatch) {
      const face = state.faces.find((f) => f.id === faceMatch[1]);
      if (!face) return fulfillJson(route, { message: 'Không tìm thấy' }, 404);
      if (method === 'PATCH') {
        Object.assign(face, body);
        return fulfillJson(route, face);
      }
      if (method === 'DELETE') {
        state.faces = state.faces.filter((f) => f.id !== face.id);
        if (state.deleteRecognitionStatus === 'READY') {
          await route.fulfill({ status: 204 });
          return true;
        }
        return fulfillJson(route, { recognitionStatus: 'SYNC_PENDING' }, 202);
      }
    }
    const zoneMatch = /^\/zones\/([^/]+)$/.exec(path);
    if (zoneMatch) {
      const zones = Object.values(state.zonesByCamera).find((z) =>
        z.some((x) => x.id === zoneMatch[1]),
      );
      const zone = zones?.find((z) => z.id === zoneMatch[1]);
      if (!zone || !zones) return fulfillJson(route, { message: 'Không tìm thấy' }, 404);
      if (method === 'PATCH') {
        Object.assign(zone, body);
        return fulfillJson(route, zone);
      }
      if (method === 'DELETE') {
        zones.splice(zones.indexOf(zone), 1);
        await route.fulfill({ status: 204 });
        return true;
      }
    }
    if (path === '/household') return fulfillJson(route, state.household);
    if (path === '/household/settings') {
      Object.assign(state.household.settings, body);
      return fulfillJson(route, {
        ...state.household.settings,
        syncStatus: 'PENDING',
        camerasUpdated: state.cameras.length,
        syncFailures: [],
      });
    }
    if (path === '/household/ai-modules') {
      if (method === 'PUT') Object.assign(state.aiModules, body);
      return fulfillJson(route, state.aiModules);
    }
    if (path === '/household/members' && method === 'POST') {
      const member: Schema['HouseholdMember'] = {
        id: 'member-new-' + sequence++,
        email: String(body.email),
        fullName: String(body.fullName),
        role: 'VIEWER',
        isActive: true,
        telegramLinked: false,
        grants: [],
      };
      state.household.members.push(member);
      return fulfillJson(route, member, 201);
    }
    const memberMatch = /^\/household\/members\/([^/]+)(\/cameras)?$/.exec(path);
    if (memberMatch) {
      const member = state.household.members.find((m) => m.id === memberMatch[1])!;
      if (memberMatch[2]) {
        member.grants = body.grants as Schema['HouseholdCameraGrant'][];
        return fulfillJson(route, member);
      }
      state.household.members = state.household.members.filter((m) => m.id !== memberMatch[1]);
      await route.fulfill({ status: 204 });
      return true;
    }
    if (path.startsWith('/household/contacts')) {
      const id = path.split('/')[3];
      if (method === 'DELETE') {
        state.household.contacts = state.household.contacts.filter((c) => c.id !== id);
        await route.fulfill({ status: 204 });
        return true;
      }
      const phone = String(body.phone ?? '').replace(/^0/, '+84');
      if (id)
        Object.assign(
          state.household.contacts.find((c) => c.id === id)!,
          body,
          { phone },
        );
      else
        state.household.contacts.push({
          id: 'contact-new-' + sequence++,
          ...body,
          phone,
          isVerified: false,
        } as Schema['HouseholdContact']);
      return fulfillJson(route, { id: id ?? state.household.contacts.at(-1)!.id }, id ? 200 : 201);
    }
    if (path === '/account' && method === 'GET') return fulfillJson(route, state.account);
    if (path === '/account/profile') {
      Object.assign(state.account, body);
      if (typeof body.phone === 'string') state.account.phone = body.phone.replace(/^0/, '+84');
      state.phone.accountPhone = state.account.phone;
      state.user.fullName = state.account.fullName;
      return fulfillJson(route, state.account);
    }
    if (path === '/account/preferences') {
      Object.assign(state.account, body);
      return fulfillJson(route, body);
    }
    if (path === '/account/password') {
      await route.fulfill({ status: 204 });
      return true;
    }
    if (path === '/account/alert-delivery/phone') {
      if (method === 'PUT') {
        Object.assign(state.phone, body);
        state.phone.phone = body.phone ? String(body.phone).replace(/^0/, '+84') : null;
        state.phone.accountPhone = state.phone.phone;
        state.account.phone = state.phone.phone;
      }
      return fulfillJson(route, state.phone);
    }
    if (path === '/account/alert-delivery/email') {
      if (method === 'PUT') {
        const target = String(body.email || state.email.accountEmail);
        if (state.email.status === 'VERIFIED' && body.enabled && target !== state.email.email) {
          state.email.pendingEmail = target;
          state.email.pendingConfirmationSent = true;
        } else
          Object.assign(state.email, {
            enabled: body.enabled,
            email: target,
            status: body.enabled ? 'PENDING' : 'OFF',
            confirmationSent: Boolean(body.enabled),
          });
      }
      return fulfillJson(route, state.email);
    }
    if (path === '/household/telegram/group') return fulfillJson(route, state.telegramGroup);
    if (path === '/household/telegram/group-link' && method === 'DELETE') {
      Object.assign(state.telegramGroup, { linked: false, groupTitle: null, linkedAt: null });
      await route.fulfill({ status: 204 });
      return true;
    }
    if (
      path === '/auth/telegram/link' ||
      path === '/household/telegram/group-link' ||
      /^\/household\/telegram\/members\/[^/]+\/link$/.test(path)
    ) {
      const token = 'synthetic-link-' + sequence++;
      return fulfillJson(route, {
        linkToken: token,
        deepLink: state.deepLink ? 'https://t.me/fixture_bot?start=' + token : null,
        expiresAt: new Date((state.qrNowMs ?? Date.now()) + state.qrLifetimeMs).toISOString(),
      });
    }
    if (path === '/household/escalation-rules') return fulfillJson(route, { data: state.rules });
    const ruleMatch = /^\/household\/escalation-rules\/([^/]+)$/.exec(path);
    if (ruleMatch) {
      const rule = state.rules.find((r) => r.eventType === ruleMatch[1])!;
      if (body.expectedVersion !== rule.version)
        return fulfillJson(route, { message: 'Version conflict' }, 409);
      Object.assign(rule, body, { version: (rule.version ?? 1) + 1 });
      return fulfillJson(route, rule);
    }
    if (path === '/wellness-schedules') {
      if (method === 'GET') return fulfillJson(route, { data: state.schedules });
      const schedule = {
        ...makeSchedule('schedule-new-' + sequence++),
        ...body,
      } as Schema['WellnessSchedule'];
      state.schedules.push(schedule);
      return fulfillJson(route, schedule, 201);
    }
    const scheduleMatch = /^\/wellness-schedules\/([^/]+)$/.exec(path);
    if (scheduleMatch) {
      const schedule = state.schedules.find((s) => s.id === scheduleMatch[1])!;
      if (method === 'PATCH') {
        Object.assign(schedule, body);
        return fulfillJson(route, schedule);
      }
      state.schedules = state.schedules.filter((s) => s.id !== scheduleMatch[1]);
      await route.fulfill({ status: 204 });
      return true;
    }
    if (path === '/wellness-checks') {
      const page = Number(url.searchParams.get('page') ?? 1);
      return fulfillJson(route, {
        data: state.checks.slice((page - 1) * 20, page * 20),
        total: state.checks.length,
      });
    }
    state.unknown.push(key);
    return fulfillJson(route, { message: 'Unhandled E2E API: ' + key }, 501);
  };
  return { handlers: [handler], state };
}

async function guardManagementNetwork(page: Page, baseURL: string, state: ManagementState) {
  const origin = new URL(baseURL).origin;
  const check = (allowApiFallback: boolean) => async (route: Route) => {
    const request = route.request(),
      url = new URL(request.url()),
      kind = request.resourceType();
    const sameOrigin = url.origin === origin;
    if (sameOrigin && url.pathname.startsWith('/api/v1/') && allowApiFallback) {
      await route.fallback();
      return;
    }
    const asset =
      sameOrigin &&
      request.method() === 'GET' &&
      (/^\/(?:_next\/|fonts\/|favicon\.ico$)/.test(url.pathname) ||
        (kind === 'image' && url.pathname === '/images/dashboard/background2.jpg'));
    const webRoute = ['/', '/login', '/auth/callback'].includes(url.pathname);
    const navigation = sameOrigin && webRoute && request.method() === 'GET' && kind === 'document';
    const rsc =
      sameOrigin &&
      webRoute &&
      request.method() === 'GET' &&
      (url.searchParams.has('_rsc') || request.headers().rsc === '1');
    if (asset || navigation || rsc) {
      await route.continue();
      return;
    }
    state.unknown.push('BLOCKED_EGRESS ' + request.method() + ' ' + url.origin + url.pathname);
    await route.abort('blockedbyclient');
  };
  // The context guard covers popups; only the original page has an installed API router.
  await page.context().route('**/*', check(false));
  await page.route('**/*', check(true));
}

export const test = base.extend<{
  management: ManagementState;
  setupManagement: (
    scenario?: 'ready' | 'empty' | 'unlinked',
    role?: E2ERole,
  ) => Promise<ManagementState>;
}>({
  serviceWorkers: 'block',
  setupManagement: async ({ page, baseURL }, use) => {
    let current: ManagementState | undefined;
    const runtimeErrors: string[] = [];
    page.on('pageerror', (e) => runtimeErrors.push(e.message));
    page.on('console', (message) => {
      if (message.type() !== 'error') return;
      const source = message.location().url;
      if (
        message.text().startsWith('Failed to load resource:') &&
        current?.expectedConsole.has(source)
      )
        return;
      runtimeErrors.push(message.text());
    });
    await use(async (scenario = 'ready', role = 'CAREGIVER') => {
      const mock = createManagementMocks(scenario);
      current = mock.state;
      current.user = { ...MOCK_USERS[role] };
      current.account = { ...current.account, ...MOCK_USERS[role] };
      await seedMockSession(page, baseURL!);
      await installApiMocks(page, mock.handlers);
      await guardManagementNetwork(page, baseURL!, current);
      return current;
    });
    expect(current?.unknown ?? [], 'Unhandled management API requests').toEqual([]);
    expect(runtimeErrors, 'Unexpected browser errors').toEqual([]);
  },
  management: async ({ setupManagement }, use) => {
    await use(await setupManagement());
  },
});
export { expect };
