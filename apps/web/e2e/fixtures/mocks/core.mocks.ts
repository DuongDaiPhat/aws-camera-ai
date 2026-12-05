import { fulfillJson, type MockRouteHandler } from '../api-mock.fixture';
import { MOCK_USERS, type E2ERole, type MockUserProfile } from '../auth.fixture';

export interface CoreMockEvent {
  id: string;
  eventType: 'PERSON_DETECTED' | 'FALL_DETECTED' | 'FIRE_SMOKE_DETECTED' | 'STRANGER_DETECTED';
  status: 'NEW' | 'NOTIFIED' | 'ACKNOWLEDGED' | 'RESOLVED';
  priority: 'P0' | 'P1' | 'P2' | 'P3';
  confidence: number;
  isFalseAlarm: boolean;
  detectedAt: string;
  camera: { id: string; name: string };
  zone: { id: string; name: string } | null;
}

export interface CoreMockCamera {
  id: string;
  deviceId: string;
  name: string;
  slug: string;
  rtspUrl: string | null;
  detectWidth: number;
  detectHeight: number;
  fps: number;
  timezone: string;
  isEnabled: boolean;
  detectionEnabled: boolean;
  retentionDays: number;
  sourceType: 'RTSP' | 'WEBCAM' | 'VIDEO_FILE';
  runtimeStatus: 'ONLINE' | 'OFFLINE' | 'SYNCING' | 'ERROR';
  source: {
    type: 'RTSP' | 'WEBCAM' | 'VIDEO_FILE';
    displayName: string | null;
    isPublishing: boolean;
    lastError: string | null;
    requiresBrowserPublisher: boolean;
  };
  frigateSync: {
    status: 'PENDING' | 'SYNCED' | 'FAILED';
    configVersion: number;
    appliedVersion: number | null;
    errorCode: string | null;
    errorMessage: string | null;
  };
  frigateSettings: {
    detectWidth: number;
    detectHeight: number;
    detectFps: number;
    minInitializedFrames: number;
  };
  debugCapabilities: {
    hasLiveStream: boolean;
    hasDetections: boolean;
  };
  configVersion: number;
  syncStatus: 'PENDING' | 'SYNCED' | 'FAILED';
  zoneCount: number;
  createdAt: string;
}

export interface CoreMockOptions {
  role?: E2ERole;
  user?: MockUserProfile;
  authProvider?: 'jwt' | 'cognito';
  loginStatus?: number;
  loginErrorMessage?: string;
  events?: CoreMockEvent[];
  cameras?: CoreMockCamera[];
}

export function createDefaultEvents(): CoreMockEvent[] {
  const now = new Date().toISOString();
  return [
    {
      id: 'evt-fall-01',
      eventType: 'FALL_DETECTED',
      status: 'NOTIFIED',
      priority: 'P1',
      confidence: 0.94,
      isFalseAlarm: false,
      detectedAt: now,
      camera: { id: 'cam-01', name: 'Camera phòng khách' },
      zone: { id: 'zone-01', name: 'Phòng khách' },
    },
    {
      id: 'evt-fire-01',
      eventType: 'FIRE_SMOKE_DETECTED',
      status: 'RESOLVED',
      priority: 'P0',
      confidence: 0.91,
      isFalseAlarm: false,
      detectedAt: now,
      camera: { id: 'cam-02', name: 'Camera nhà bếp' },
      zone: { id: 'zone-02', name: 'Nhà bếp' },
    },
    {
      id: 'evt-person-01',
      eventType: 'PERSON_DETECTED',
      status: 'RESOLVED',
      priority: 'P3',
      confidence: 0.96,
      isFalseAlarm: false,
      detectedAt: now,
      camera: { id: 'cam-01', name: 'Camera phòng khách' },
      zone: { id: 'zone-01', name: 'Phòng khách' },
    },
  ];
}

export function createDefaultCameras(): CoreMockCamera[] {
  return [
    {
      id: 'cam-01',
      deviceId: 'dev-01',
      name: 'Camera phòng khách',
      slug: 'living_room',
      rtspUrl: null,
      detectWidth: 1280,
      detectHeight: 720,
      fps: 5,
      timezone: 'Asia/Ho_Chi_Minh',
      isEnabled: true,
      detectionEnabled: true,
      retentionDays: 7,
      sourceType: 'RTSP',
      runtimeStatus: 'ONLINE',
      source: {
        type: 'RTSP',
        displayName: 'RTSP Phòng khách',
        isPublishing: true,
        lastError: null,
        requiresBrowserPublisher: false,
      },
      frigateSync: {
        status: 'SYNCED',
        configVersion: 1,
        appliedVersion: 1,
        errorCode: null,
        errorMessage: null,
      },
      frigateSettings: {
        detectWidth: 1280,
        detectHeight: 720,
        detectFps: 5,
        minInitializedFrames: 2,
      },
      debugCapabilities: {
        hasLiveStream: true,
        hasDetections: true,
      },
      configVersion: 1,
      syncStatus: 'SYNCED',
      zoneCount: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
    },
    {
      id: 'cam-02',
      deviceId: 'dev-01',
      name: 'Camera nhà bếp',
      slug: 'kitchen',
      rtspUrl: null,
      detectWidth: 1280,
      detectHeight: 720,
      fps: 5,
      timezone: 'Asia/Ho_Chi_Minh',
      isEnabled: true,
      detectionEnabled: true,
      retentionDays: 7,
      sourceType: 'RTSP',
      runtimeStatus: 'ONLINE',
      source: {
        type: 'RTSP',
        displayName: 'RTSP Nhà bếp',
        isPublishing: true,
        lastError: null,
        requiresBrowserPublisher: false,
      },
      frigateSync: {
        status: 'SYNCED',
        configVersion: 1,
        appliedVersion: 1,
        errorCode: null,
        errorMessage: null,
      },
      frigateSettings: {
        detectWidth: 1280,
        detectHeight: 720,
        detectFps: 5,
        minInitializedFrames: 2,
      },
      debugCapabilities: {
        hasLiveStream: true,
        hasDetections: true,
      },
      configVersion: 1,
      syncStatus: 'SYNCED',
      zoneCount: 1,
      createdAt: '2026-11-01T00:00:00.000Z',
    },
  ];
}

export function createCoreMockHandlers(options: CoreMockOptions = {}): MockRouteHandler[] {
  const role = options.role ?? 'CAREGIVER';
  const user = options.user ?? MOCK_USERS[role];
  const authProvider = options.authProvider ?? 'jwt';
  const events = [...(options.events ?? createDefaultEvents())];
  const cameras = [...(options.cameras ?? createDefaultCameras())];

  const handler: MockRouteHandler = async ({ route, url, path, method }) => {
    if (path === '/auth/config' && method === 'GET') {
      if (authProvider === 'cognito') {
        return fulfillJson(route, {
          provider: 'cognito',
          cognito: {
            authority: 'https://cognito-idp.ap-southeast-1.amazonaws.com/ap-southeast-1_e2e',
            clientId: 'e2e-client-id',
            domain: 'https://argusai-e2e.auth.ap-southeast-1.amazoncognito.com',
            scope: 'openid email profile',
          },
        });
      }
      return fulfillJson(route, { provider: 'jwt' });
    }

    if (path === '/auth/login' && method === 'POST') {
      if (options.loginStatus && options.loginStatus !== 200) {
        return fulfillJson(
          route,
          { message: options.loginErrorMessage ?? 'Login failed' },
          options.loginStatus,
        );
      }
      return fulfillJson(route, {
        accessToken: 'e2e-jwt-access-token',
        refreshToken: 'e2e-jwt-refresh-token',
        expiresIn: 3600,
        user,
      });
    }

    if (path === '/auth/cognito-token' && method === 'POST') {
      if (options.loginStatus && options.loginStatus !== 200) {
        return fulfillJson(
          route,
          { message: options.loginErrorMessage ?? 'Cognito auth failed' },
          options.loginStatus,
        );
      }
      return fulfillJson(route, {
        access_token: 'e2e-cognito-access-token',
        id_token: 'e2e-cognito-id-token',
        refresh_token: 'e2e-cognito-refresh-token',
        expires_in: 3600,
        token_type: 'Bearer',
      });
    }

    if (path === '/auth/me' && method === 'GET') {
      return fulfillJson(route, user);
    }

    if (path === '/auth/logout' && method === 'POST') {
      await route.fulfill({ status: 204, body: '' });
      return true;
    }

    if (path === '/health' && method === 'GET') {
      return fulfillJson(route, { status: 'ok', service: 'orchestrator', version: 'e2e-mock' });
    }

    if (path === '/events/stats' && method === 'GET') {
      const pending = events.filter((e) => e.status === 'NEW' || e.status === 'NOTIFIED');
      return fulfillJson(route, {
        cameraTotalCount: cameras.length,
        cameraOnlineCount: cameras.filter((c) => c.runtimeStatus === 'ONLINE').length,
        totalEvents: events.length,
        personDetectedCount: events.filter((e) => e.eventType === 'PERSON_DETECTED').length,
        pendingCount: pending.length,
        windowHours: 24,
        latestPendingEvent: pending[0]
          ? {
              id: pending[0].id,
              cameraName: pending[0].camera.name,
              zoneName: pending[0].zone?.name ?? null,
              detectedAt: pending[0].detectedAt,
            }
          : null,
      });
    }

    if (path === '/events' && method === 'GET') {
      const eventType = url.searchParams.get('eventType');
      const status = url.searchParams.get('status');
      let filtered = events;
      if (eventType) filtered = filtered.filter((e) => e.eventType === eventType);
      if (status) filtered = filtered.filter((e) => e.status === status);
      return fulfillJson(route, {
        data: filtered,
        meta: { total: filtered.length, page: 1, pageSize: 100 },
      });
    }

    const detailMatch = /^\/events\/([^/]+)$/.exec(path);
    if (detailMatch && method === 'GET') {
      const target = events.find((e) => e.id === detailMatch[1]);
      if (!target) return fulfillJson(route, { message: 'Not found' }, 404);
      return fulfillJson(route, {
        ...target,
        media: [],
        aiResults: [],
        statusHistory: [],
        confirmations: [],
      });
    }

    const ackMatch = /^\/events\/([^/]+)\/(acknowledge|resolve)$/.exec(path);
    if (ackMatch && method === 'POST') {
      const target = events.find((e) => e.id === ackMatch[1]);
      if (!target) return fulfillJson(route, { message: 'Not found' }, 404);
      target.status = ackMatch[2] === 'acknowledge' ? 'ACKNOWLEDGED' : 'RESOLVED';
      return fulfillJson(route, target);
    }

    if (path === '/cameras' && method === 'GET') {
      return fulfillJson(route, { data: cameras });
    }

    if (path === '/playback/days' && method === 'GET') {
      const today = new Date().toISOString().slice(0, 10);
      return fulfillJson(route, { days: [today] });
    }

    if (path === '/playback/recordings' && method === 'GET') {
      return fulfillJson(route, { data: [] });
    }

    if (path === '/admin/overview' && method === 'GET') {
      return fulfillJson(route, {
        generatedAt: new Date().toISOString(),
        overallStatus: 'ok',
        services: [
          { key: 'database', name: 'PostgreSQL', status: 'ok', detail: 'Connected' },
          { key: 'redis', name: 'Redis', status: 'ok', detail: 'Connected' },
        ],
        counts: {
          householdCount: 2,
          totalAccounts: 5,
          activeAccounts: 5,
          inactiveAccounts: 0,
          adminAccounts: 1,
          totalCameras: cameras.length,
          enabledCameras: cameras.length,
          disabledCameras: 0,
          storageUsedBytes: 1024 * 1024 * 128,
          allocatedStorageQuotaGb: 50,
          recordingErrors24h: 0,
          aiErrors24h: 0,
          notificationErrors24h: 0,
        },
        trends: [],
      });
    }

    return false;
  };

  return [handler];
}
