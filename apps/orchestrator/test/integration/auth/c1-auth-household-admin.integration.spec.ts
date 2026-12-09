import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import {
  CognitoIdentityProviderClient,
  TooManyRequestsException,
} from '@aws-sdk/client-cognito-identity-provider';
import { SQSClient } from '@aws-sdk/client-sqs';
import { hash } from 'argon2';
import cookieParser from 'cookie-parser';
import { Pool } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import YAML from 'yaml';
import { AdminModule } from '../../../src/admin/admin.module';
import { AdminRepository } from '../../../src/admin/admin.repository';
import { AiResultsModule } from '../../../src/ai-results/ai-results.module';
import { AiResultsService } from '../../../src/ai-results/ai-results.service';
import { AuthModule } from '../../../src/auth/auth.module';
import type { UserRole } from '../../../src/auth/auth.types';
import { CognitoVerifierService } from '../../../src/auth/cognito-verifier.service';
import { DatabaseModule, PG_POOL } from '../../../src/database/database.module';
import { DatabaseService } from '../../../src/database/database.service';
import { CamerasRepository } from '../../../src/cameras/cameras.repository';
import { EventsModule } from '../../../src/events/events.module';
import { EventsRepository } from '../../../src/events/events.repository';
import { EventsService } from '../../../src/events/events.service';
import {
  FaceRecognitionWorker,
  type MatchFaceJob,
} from '../../../src/face-recognition/face-recognition.worker';
import { PoseFrameConsumer } from '../../../src/fall-detection/consumer/pose-frame.consumer';
import { FallIncidentCoordinator } from '../../../src/fall-detection/coordinator/fall-incident.coordinator';
import { PoseInferenceAdapter } from '../../../src/fall-detection/adapter/pose-inference.adapter';
import { RestAreaEvaluator } from '../../../src/fall-detection/evaluator/rest-area.evaluator';
import { FallIncidentRepository } from '../../../src/fall-detection/repository/fall-incident.repository';
import { FireAiClient } from '../../../src/fire/fire-ai.client';
import { FireConfig } from '../../../src/fire/fire.config';
import { FireIncidentsRepository } from '../../../src/fire/fire-incidents.repository';
import { FireProcessorService } from '../../../src/fire/fire-processor.service';
import { FireTelemetry } from '../../../src/fire/fire-telemetry.service';
import { FrigateDetectionTrackerService } from '../../../src/frigate/frigate-detection-tracker.service';
import { MqttConsumerService } from '../../../src/ingestion/mqtt-consumer.service';
import { ZoneResultProducerService } from '../../../src/ingestion/zone-result-producer.service';
import { EventMediaRepository } from '../../../src/media/event-media.repository';
import { FrigateMediaAdapter } from '../../../src/media/frigate-media.adapter';
import { MediaService } from '../../../src/media/media.service';
import { WellnessService } from '../../../src/wellness/wellness.service';
import { WellnessSourceAdapter } from '../../../src/wellness/wellness-source.adapter';
import { ZonesModule } from '../../../src/zones/zones.module';
import { ZonesRepository } from '../../../src/zones/zones.repository';
import { ZoneScheduleService } from '../../../src/zones/zone-schedule.service';
import type { Job } from 'bullmq';
import { HealthModule } from '../../../src/health/health.module';
import { HouseholdModule } from '../../../src/household/household.module';
import { STORAGE_SERVICE, type IStorageService } from '../../../src/storage/storage.interface';
import { StorageModule } from '../../../src/storage/storage.module';

const PASSWORD = 'C1-integration-password';

interface Actor {
  id: string;
  email: string;
  token: string;
  cookie: string;
}

interface HttpOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  token?: string;
  cookie?: string;
  headers?: Record<string, string>;
  body?: object;
}

async function readJson<T>(response: Response, expectedStatus: number): Promise<T> {
  expect(response.status).toBe(expectedStatus);
  return (await response.json()) as T;
}

function createMemoryStorage(): IStorageService {
  const objects = new Map<string, Buffer>();
  return {
    async upload(key, body, contentType) {
      objects.set(key, Buffer.from(body));
      return {
        bucket: 'c1-integration-bucket',
        key,
        sizeBytes: body.byteLength,
        contentType,
      };
    },
    async download(key) {
      const stored = objects.get(key);
      if (!stored) throw new Error(`Missing key ${key}`);
      return Buffer.from(stored);
    },
    async getPresignedUrl(key) {
      return {
        url: `https://storage.example.test/${encodeURIComponent(key)}`,
        expiresAt: new Date(Date.now() + 60_000),
      };
    },
    async delete(key) {
      objects.delete(key);
    },
  };
}

describe('Tích hợp Cluster 1 với PostgreSQL 16 đã migrate', () => {
  jest.setTimeout(120_000);

  let postgres: StartedTestContainer | undefined;
  let httpStub: Server;
  let stubBaseUrl: string;
  let app: INestApplication | undefined;
  let pool: Pool;
  let databaseUrl: string;
  let origin: string;
  let passwordHash: string;
  let internalToken: string;

  const aiHealthy = true;
  let jwksHealthy = true;
  let frigateRaw = 'cameras: {}\n';
  let frigateUpdatedAt = 1_000;

  let sysAdmin: Actor;
  let secondAdmin: Actor;
  let ownerA: Actor;
  let ownerB: Actor;
  let viewerA: Actor;
  let cameraB: string;
  const inferenceCalls = { face: 0, pose: 0, fire: 0 };
  let faceArrived: (() => void) | undefined;
  let releaseFace: Promise<void> | undefined;

  async function request(path: string, options: HttpOptions = {}): Promise<Response> {
    const { method = 'GET', token, cookie, headers = {}, body } = options;
    return fetch(origin + path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  }

  async function login(email: string, secretPassword = PASSWORD): Promise<Omit<Actor, 'id'>> {
    const res = await request('/auth/login', {
      method: 'POST',
      body: { email, password: secretPassword },
    });
    const payload = await readJson<{ accessToken: string }>(res, 200);
    const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
    return { email, token: payload.accessToken, cookie };
  }

  async function seedActor(
    email: string,
    role: UserRole,
    householdOwnerId?: string,
  ): Promise<Actor> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role, household_owner_id)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [email, passwordHash, `C1 ${role}`, role, householdOwnerId ?? null],
    );
    const session = await login(email);
    return { id: rows[0].id, ...session };
  }

  async function seedCamera(ownerId: string, slug: string): Promise<string> {
    const { rows: devices } = await pool.query<{ id: string }>(
      `INSERT INTO devices (owner_user_id, name, device_type, status)
       VALUES ($1, $2, 'EDGE_GATEWAY', 'ONLINE') RETURNING id`,
      [ownerId, slug],
    );
    const { rows: cameras } = await pool.query<{ id: string }>(
      `INSERT INTO cameras (device_id, name, slug, rtsp_url) VALUES ($1, $2, $2, $3) RETURNING id`,
      [devices[0].id, slug, `rtsp://127.0.0.1:8554/${slug}`],
    );
    await pool.query(
      `INSERT INTO camera_sources (camera_id, source_type, rtsp_url) VALUES ($1, 'RTSP', $2)`,
      [cameras[0].id, `rtsp://127.0.0.1:8554/${slug}`],
    );
    await pool.query(`INSERT INTO camera_frigate_settings (camera_id) VALUES ($1)`, [
      cameras[0].id,
    ]);
    return cameras[0].id;
  }

  beforeAll(async () => {
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'c1_integration',
        POSTGRES_PASSWORD: 'isolated-fixture',
        POSTGRES_USER: 'postgres',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();

    httpStub = createServer(async (req, res) => {
      // Giả lập HTTP inference để kiểm tra ranh giới module, không phải độ chính xác của mô hình.
      if (
        req.method === 'POST' &&
        ['/face/match', '/pose/fall', '/fire/detect'].includes(req.url ?? '')
      ) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const form = await new Request('http://fixture.test', {
          method: 'POST',
          headers: { 'content-type': String(req.headers['content-type']) },
          body: Buffer.concat(chunks),
        }).formData();
        const field = (key: string): string => String(form.get(key));
        let body: object;
        if (req.url === '/face/match') {
          inferenceCalls.face++;
          faceArrived?.();
          if (releaseFace) await releaseFace;
          body = {
            requestId: randomUUID(),
            collectionVersion: Number(field('collectionVersion')),
            personStatus: 'UNKNOWN',
            modelVersion: 'c1-http-fixture',
            processedAt: new Date().toISOString(),
            similarity: null,
            labelConfidence: 0.9,
            confidencePolicyVersion: 'v1',
            qualityReason: null,
            matchedKnownFaceId: null,
            matchedPersonName: null,
            error: null,
          };
        } else if (req.url === '/pose/fall') {
          inferenceCalls.pose++;
          body = {
            trackId: field('trackId'),
            cameraSlug: field('cameraSlug'),
            sourceSessionId: field('sourceSessionId'),
            frameId: field('frameId'),
            observedAt: field('frameTimestamp'),
            poseAvailable: true,
            state: 'MONITORING',
            reason: 'UPRIGHT',
            modelVersion: 'c1-http-fixture',
            processedAt: new Date().toISOString(),
            error: null,
          };
        } else {
          inferenceCalls.fire++;
          const fire = new FireConfig(app!.get(ConfigService));
          body = {
            confirmed: false,
            detections: [],
            modelVersion: fire.modelVersion,
            processedAt: new Date().toISOString(),
            cameraSlug: field('cameraSlug'),
            sourceSessionId: field('sourceSessionId'),
            frameId: field('frameId'),
            observedAt: field('frameTimestamp'),
            isReplay: false,
            consecutiveFrames: 0,
            requiredFrames: 3,
            maxConfidence: null,
            episodeId: null,
            firstQualifiedAt: null,
            confirmedAt: null,
            windowSeconds: fire.windowSeconds,
            maxFrameGapSeconds: fire.gapSeconds,
            thresholdUsed: fire.threshold,
            qualifyingFrameIds: [],
            qualifyingFrameTimestamps: [],
            incidentConfidence: null,
            confidencePolicyVersion: 'fire-only-temporal-min-v1',
            reason: 'NEGATIVE',
            error: null,
          };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
        return;
      }
      if (req.url === '/health') {
        res.writeHead(aiHealthy ? 200 : 503).end();
        return;
      }
      if (req.url?.endsWith('/.well-known/jwks.json')) {
        if (!jwksHealthy) {
          res.writeHead(500).end('jwks error');
          return;
        }
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'c1-key-1', n: 'abc', e: 'AQAB' }] }));
        return;
      }
      if (req.method === 'POST' && req.url?.startsWith('/api/config/save')) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        frigateRaw = Buffer.concat(chunks).toString('utf8');
        frigateUpdatedAt += 10;
        res.writeHead(200).end();
        return;
      }
      if (req.url === '/api/config/raw') {
        res.writeHead(200).end(frigateRaw);
        return;
      }
      const body =
        req.url === '/api/config'
          ? YAML.parse(frigateRaw)
          : { service: { uptime: 1, last_updated: frigateUpdatedAt + 1 }, cameras: {} };
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    });
    await new Promise<void>((ready) => httpStub.listen(0, '127.0.0.1', ready));
    stubBaseUrl = `http://127.0.0.1:${(httpStub.address() as AddressInfo).port}`;

    const example = parseEnv(
      await readFile(resolve(__dirname, '../../../../../.env.example'), 'utf8'),
    );
    databaseUrl = `postgresql://postgres:isolated-fixture@${postgres.getHost()}:${postgres.getMappedPort(5432)}/c1_integration`;
    internalToken = randomUUID();
    const settings = {
      ...example,
      DATABASE_URL: databaseUrl,
      AUTH_PROVIDER: 'jwt',
      JWT_SECRET: randomUUID(),
      JWT_ACCESS_TTL: '3600',
      JWT_REFRESH_TTL: '7200',
      AI_SERVICE_URL: stubBaseUrl,
      FRIGATE_URL: stubBaseUrl,
      FRIGATE_SYNC_TIMEOUT_MS: '500',
      MINIO_ENDPOINT: 'http://127.0.0.1:1',
      MINIO_ROOT_PASSWORD: 'isolated-fixture',
      INTERNAL_SERVICE_TOKEN: internalToken,
      FACE_JOB_TRANSPORT: 'bullmq',
      NOTIFICATION_DRIVER: 'local',
      TELEGRAM_ENABLED: 'false',
      AI_INTERNAL_TOKEN: 'c1-fixture-internal',
      M2A_ENABLED: 'true',
      M3_ENABLED: 'true',
      M5_ENABLED: 'true',
      POSE_MAX_STALE_FRAME_SECONDS: '5',
      POSE_REQUEST_TIMEOUT_MS: '5000',
      FALL_IMMOBILITY_SECONDS: '3',
    };

    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          load: [() => settings],
        }),
        DatabaseModule,
        StorageModule,
        AuthModule,
        HouseholdModule,
        AdminModule,
        HealthModule,
        EventsModule,
        AiResultsModule,
        ZonesModule,
      ],
    })
      .overrideProvider(STORAGE_SERVICE)
      .useValue(createMemoryStorage())
      .compile();

    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    pool = app.get<Pool>(PG_POOL);
    const migrations = resolve(__dirname, '../../../../../db/migrations');
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith('.sql')).sort()) {
      await pool.query(await readFile(resolve(migrations, file), 'utf8'));
    }
    await app.listen(0, '127.0.0.1');
    origin = `${await app.getUrl()}/api/v1`;

    passwordHash = await hash(PASSWORD);
    sysAdmin = await seedActor('admin@camerai.local', 'ADMIN');
    secondAdmin = await seedActor('admin-backup@example.test', 'ADMIN');
    ownerA = await seedActor('c1-owner-a@example.test', 'CAREGIVER');
    ownerB = await seedActor('c1-owner-b@example.test', 'CAREGIVER');
    viewerA = await seedActor('c1-viewer-a@example.test', 'VIEWER', ownerA.id);
    cameraB = await seedCamera(ownerB.id, 'c1_cam_b');
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      try {
        await new Promise<void>((done) => httpStub.close(() => done()));
      } finally {
        await postgres?.stop();
      }
    }
  });

  it('IT-C1-ADMIN-001 thực thi ADMIN RBAC và trả về tổng quan hợp nhất, tài nguyên non-admin và chẩn đoán dịch vụ từ PostgreSQL', async () => {
    expect((await request('/admin/overview')).status).toBe(401);
    expect((await request('/admin/overview', { token: ownerA.token })).status).toBe(403);
    expect((await request('/admin/resources', { token: viewerA.token })).status).toBe(403);

    const overview = await readJson<{
      overallStatus: string;
      counts: { adminAccounts: number; householdCount: number; totalAccounts: number };
      services: Array<{ key: string; status: string }>;
    }>(await request('/admin/overview', { token: sysAdmin.token }), 200);
    expect(overview.overallStatus).toBe('ok');
    expect(overview.counts.adminAccounts).toBe(2);
    expect(overview.counts.householdCount).toBeGreaterThanOrEqual(2);
    expect(overview.services.every((s) => s.status === 'ok')).toBe(true);

    const resources = await readJson<{
      defaults: { defaultMaxCameras: number };
      households: Array<{ ownerId: string }>;
    }>(await request('/admin/resources', { token: sysAdmin.token }), 200);
    expect(resources.defaults.defaultMaxCameras).toBe(8);
    expect(resources.households.map((h) => h.ownerId)).toEqual(
      expect.arrayContaining([ownerA.id, ownerB.id]),
    );
    expect(resources.households.map((h) => h.ownerId)).not.toContain(sysAdmin.id);

    const services = await readJson<{
      checkedAt: string;
      connections: Array<{ id: string; status: string }>;
    }>(
      await request('/admin/services?incidentPage=1&incidentPageSize=5', { token: sysAdmin.token }),
      200,
    );
    expect(services.connections.every((c) => c.status === 'ok')).toBe(true);
  });

  it('IT-C1-ADMIN-002 truy vấn audit_logs của PostgreSQL với bộ lọc SQL và che các khóa nhạy cảm bên trong mảng JSONB lồng nhau', async () => {
    const marker = `IT-AUDIT-${randomUUID()}`;
    await pool.query(
      `INSERT INTO audit_logs (actor_user_id, action, entity_type, entity_id, metadata)
       VALUES ($1, 'IT_AUDIT_ARRAY_TEST', 'user', $2, $3::jsonb)`,
      [
        sysAdmin.id,
        viewerA.id,
        JSON.stringify({
          marker,
          nested: { accessToken: 'leak-obj', safeNote: 'kept' },
          items: [
            { refreshToken: 'leak-in-array', label: 'row-1' },
            [{ clientSecret: 'leak-deep-array' }],
          ],
        }),
      ],
    );

    const page = await readJson<{
      total: number;
      items: Array<{ action: string; metadata: Record<string, unknown> }>;
    }>(
      await request(
        `/admin/audit-logs?action=IT_AUDIT_ARRAY_TEST&entityType=user&search=${encodeURIComponent('admin@camerai.local')}&page=1&pageSize=10`,
        { token: sysAdmin.token },
      ),
      200,
    );
    expect(page.total).toBe(1);
    expect(page.items[0].metadata).toEqual({
      marker,
      nested: { accessToken: '[REDACTED]', safeNote: 'kept' },
      items: [{ refreshToken: '[REDACTED]', label: 'row-1' }, [{ clientSecret: '[REDACTED]' }]],
    });
  });

  it('IT-C1-ADMIN-003 thực thi khóa dòng PostgreSQL FOR UPDATE để việc đình chỉ chéo đồng thời giữa các admin không bao giờ để lại 0 admin hoạt động', async () => {
    expect(
      (
        await request(`/admin/users/${sysAdmin.id}/status`, {
          method: 'PATCH',
          token: sysAdmin.token,
          body: { isActive: false },
        })
      ).status,
    ).toBe(409);

    const suspendViewer = await readJson<{ id: string; isActive: boolean }>(
      await request(`/admin/users/${viewerA.id}/status`, {
        method: 'PATCH',
        token: sysAdmin.token,
        body: { isActive: false },
      }),
      200,
    );
    expect(suspendViewer.isActive).toBe(false);

    await readJson<{ isActive: boolean }>(
      await request(`/admin/users/${viewerA.id}/status`, {
        method: 'PATCH',
        token: sysAdmin.token,
        body: { isActive: true },
      }),
      200,
    );

    // Điều kiện tranh chấp đình chỉ chéo đồng thời thực tế giữa 2 ADMIN đang hoạt động duy nhất:
    const [resA, resB] = await Promise.all([
      request(`/admin/users/${secondAdmin.id}/status`, {
        method: 'PATCH',
        token: sysAdmin.token,
        body: { isActive: false },
      }),
      request(`/admin/users/${sysAdmin.id}/status`, {
        method: 'PATCH',
        token: secondAdmin.token,
        body: { isActive: false },
      }),
    ]);
    expect([resA.status, resB.status].sort((a, b) => a - b)).toEqual([200, 403]);

    const activeAdmins = await pool.query<{ id: string }>(
      `SELECT id FROM users WHERE role = 'ADMIN' AND is_active`,
    );
    expect(activeAdmins.rows).toHaveLength(1);
    const survivorId = activeAdmins.rows[0].id;
    const disabledId = survivorId === sysAdmin.id ? secondAdmin.id : sysAdmin.id;

    // Phòng vệ theo chiều sâu ở tầng repository từ chối đình chỉ ADMIN đang hoạt động duy nhất còn lại.
    const adminRepo = app!.get(AdminRepository);
    await expect(adminRepo.updateUserActiveStatus(survivorId, survivorId, false)).resolves.toEqual({
      status: 'last_admin',
    });

    // Kích hoạt lại cả hai admin một cách sạch sẽ cho các bài test còn lại.
    const survivorToken = survivorId === sysAdmin.id ? sysAdmin.token : secondAdmin.token;
    await readJson(
      await request(`/admin/users/${disabledId}/status`, {
        method: 'PATCH',
        token: survivorToken,
        body: { isActive: true },
      }),
      200,
    );
  });

  it('IT-C1-ADMIN-004 lưu trữ hạn mức hộ gia đình, giới hạn tài nguyên và cài đặt hệ thống với khả năng đọc lại ngay trong transaction', async () => {
    const quota = await readJson<{ maxCameras: number; servicePlan: string }>(
      await request(`/admin/households/${ownerA.id}/quota`, {
        method: 'PATCH',
        token: sysAdmin.token,
        body: { maxCameras: 16, storageQuotaGb: 250, retentionDays: 60, servicePlan: 'PREMIUM' },
      }),
      200,
    );
    expect(quota).toMatchObject({ maxCameras: 16, servicePlan: 'PREMIUM' });

    const limits = await readJson<{
      defaultMaxCameras: number;
      defaultStorageQuotaGb: number;
      defaultRetentionDays: number;
      allowedRetentionDays: number[];
    }>(
      await request('/admin/resources', {
        method: 'PATCH',
        token: sysAdmin.token,
        body: {
          defaultMaxCameras: 12,
          defaultStorageQuotaGb: 300,
          defaultRetentionDays: 14,
          allowedRetentionDays: [7, 14, 30],
        },
      }),
      200,
    );
    expect(limits).toMatchObject({
      defaultMaxCameras: 12,
      defaultStorageQuotaGb: 300,
      defaultRetentionDays: 14,
      allowedRetentionDays: [7, 14, 30],
    });

    const savedSettings = await readJson<{
      sessionTimeoutMinutes: number;
      requireMfaForAdmin: boolean;
      allowSelfSignup: boolean;
      maxLoginAttempts: number;
      aiConfidenceFloor: number;
      maxUploadMb: number;
    }>(
      await request('/admin/settings', {
        method: 'PATCH',
        token: sysAdmin.token,
        body: {
          sessionTimeoutMinutes: 90,
          requireMfaForAdmin: true,
          allowSelfSignup: false,
          maxLoginAttempts: 8,
          aiConfidenceFloor: 0.72,
          maxUploadMb: 25,
        },
      }),
      200,
    );
    expect(savedSettings).toMatchObject({
      sessionTimeoutMinutes: 90,
      requireMfaForAdmin: true,
      allowSelfSignup: false,
      maxLoginAttempts: 8,
      aiConfidenceFloor: 0.72,
      maxUploadMb: 25,
    });

    const settingsView = await readJson<{
      loginPolicy: {
        requireMfaForAdmin: boolean;
        allowSelfSignup: boolean;
        maxLoginAttempts: number;
      };
      technicalLimits: { aiConfidenceFloor: number; maxUploadMb: number };
    }>(await request('/admin/settings', { token: sysAdmin.token }), 200);
    expect(settingsView.loginPolicy).toMatchObject({
      requireMfaForAdmin: true,
      allowSelfSignup: false,
      maxLoginAttempts: 8,
    });
    expect(settingsView.technicalLimits).toEqual({ aiConfidenceFloor: 0.72, maxUploadMb: 25 });

    const audits = await pool.query<{ action: string }>(
      `SELECT action FROM audit_logs
       WHERE action IN ('HOUSEHOLD_QUOTA_UPDATED','RESOURCE_LIMITS_UPDATED','SYSTEM_SETTINGS_UPDATED')`,
    );
    expect(audits.rows.map((r) => r.action)).toEqual(
      expect.arrayContaining([
        'HOUSEHOLD_QUOTA_UPDATED',
        'RESOURCE_LIMITS_UPDATED',
        'SYSTEM_SETTINGS_UPDATED',
      ]),
    );
  });

  it('IT-C1-HH-001 tạo camera/cài đặt hộ gia đình, cô lập hai hộ gia đình và chặn vai trò VIEWER', async () => {
    expect((await request('/household', { token: viewerA.token })).status).toBe(403);

    const savedSettings = await readJson<{ retentionDays: number; syncFailures: string[] }>(
      await request('/household/settings', {
        method: 'PUT',
        token: ownerA.token,
        body: { retentionDays: 14, storageQuotaGb: 180 },
      }),
      200,
    );
    expect(savedSettings).toEqual({ retentionDays: 14, storageQuotaGb: 180, syncFailures: [] });

    const camA = await readJson<{ id: string; name: string; retentionDays: number }>(
      await request('/household/cameras', {
        method: 'POST',
        token: ownerA.token,
        body: { name: 'C1 Living Room' },
      }),
      201,
    );
    expect(camA).toMatchObject({ name: 'C1 Living Room', retentionDays: 14 });

    const snapA = await readJson<{
      ownerId: string;
      cameras: Array<{ id: string }>;
      settings: { retentionDays: number };
    }>(await request('/household', { token: ownerA.token }), 200);
    const snapB = await readJson<{
      ownerId: string;
      cameras: Array<{ id: string }>;
    }>(await request('/household', { token: ownerB.token }), 200);

    expect(snapA.ownerId).toBe(ownerA.id);
    expect(snapA.cameras.map((c) => c.id)).toContain(camA.id);
    expect(snapA.cameras.map((c) => c.id)).not.toContain(cameraB);
    expect(snapB.cameras.map((c) => c.id)).toContain(cameraB);
    expect(snapB.cameras.map((c) => c.id)).not.toContain(camA.id);
  });

  it('IT-C1-HH-002 quản lý thành viên VIEWER cục bộ, chặn cấp quyền camera chéo hộ gia đình và thu hồi phiên DB khi xóa thành viên', async () => {
    const createdCam = await readJson<{ id: string }>(
      await request('/household/cameras', {
        method: 'POST',
        token: ownerA.token,
        body: { name: 'C1 Hallway' },
      }),
      201,
    );

    const memberEmail = 'c1-new-viewer@example.test';
    const member = await readJson<{ id: string; email: string }>(
      await request('/household/members', {
        method: 'POST',
        token: ownerA.token,
        body: { email: memberEmail, fullName: 'C1 Member', password: PASSWORD },
      }),
      201,
    );
    const memberSession = await login(memberEmail);

    expect(
      (
        await request(`/household/members/${member.id}/cameras`, {
          method: 'PUT',
          token: ownerA.token,
          body: { grants: [{ cameraId: cameraB, canLive: true, canPlayback: false }] },
        })
      ).status,
    ).toBe(400);

    await readJson<{ saved: boolean }>(
      await request(`/household/members/${member.id}/cameras`, {
        method: 'PUT',
        token: ownerA.token,
        body: { grants: [{ cameraId: createdCam.id, canLive: true, canPlayback: true }] },
      }),
      200,
    );

    expect(
      (await request(`/household/members/${member.id}`, { method: 'DELETE', token: ownerB.token }))
        .status,
    ).toBe(404);
    expect(
      (await request(`/household/members/${member.id}`, { method: 'DELETE', token: ownerA.token }))
        .status,
    ).toBe(204);

    expect(
      (await request('/auth/refresh', { method: 'POST', cookie: memberSession.cookie, body: {} }))
        .status,
    ).toBe(401);
    const grantsAfter = await pool.query(
      'SELECT camera_id FROM camera_access_grants WHERE user_id = $1',
      [member.id],
    );
    expect(grantsAfter.rows).toHaveLength(0);
  });

  it('IT-C1-HH-003 quản lý liên hệ khẩn cấp, từ chối trùng độ ưu tiên 23505 (HTTP 409) và cô lập giữa các hộ gia đình', async () => {
    const first = await readJson<{ id: string }>(
      await request('/household/contacts', {
        method: 'POST',
        token: ownerA.token,
        body: { name: 'Emergency A', phone: '+84901234567', priority: 1, isEnabled: true },
      }),
      201,
    );

    expect(
      (
        await request('/household/contacts', {
          method: 'POST',
          token: ownerA.token,
          body: { name: 'Conflict Priority', phone: '+84901234568', priority: 1, isEnabled: true },
        })
      ).status,
    ).toBe(409);

    expect(
      (
        await request(`/household/contacts/${first.id}`, {
          method: 'PUT',
          token: ownerB.token,
          body: { name: 'Hijack', phone: '+84909999999', priority: 1, isEnabled: false },
        })
      ).status,
    ).toBe(404);

    await readJson<{ id: string }>(
      await request(`/household/contacts/${first.id}`, {
        method: 'PUT',
        token: ownerA.token,
        body: { name: 'Emergency A2', phone: '+84901234569', priority: 2, isEnabled: true },
      }),
      200,
    );

    expect(
      (await request(`/household/contacts/${first.id}`, { method: 'DELETE', token: ownerA.token }))
        .status,
    ).toBe(204);
  });

  it('IT-C1-HH-004 cập nhật quy tắc leo thang hộ gia đình với khóa phiên bản lạc quan (optimistic locking) và cô lập hộ gia đình', async () => {
    const listA = await readJson<{ data: Array<{ eventType: string; version: number }> }>(
      await request('/household/escalation-rules', { token: ownerA.token }),
      200,
    );
    const targetRule = listA.data.find((r) => r.eventType === 'FALL_DETECTED') ?? listA.data[0];

    const saved = await readJson<{ eventType: string; version: number; tWaitSeconds: number }>(
      await request(`/household/escalation-rules/${targetRule.eventType}`, {
        method: 'PUT',
        token: ownerA.token,
        body: {
          tLow: 0.45,
          tHigh: 0.78,
          tWaitSeconds: 45,
          highWaitSeconds: 15,
          expectedVersion: targetRule.version,
        },
      }),
      200,
    );
    expect(saved.version).toBe(targetRule.version + 1);
    expect(saved.tWaitSeconds).toBe(45);

    expect(
      (
        await request(`/household/escalation-rules/${targetRule.eventType}`, {
          method: 'PUT',
          token: ownerA.token,
          body: {
            tLow: 0.45,
            tHigh: 0.78,
            tWaitSeconds: 50,
            highWaitSeconds: 15,
            expectedVersion: targetRule.version,
          },
        })
      ).status,
    ).toBe(409);

    const listB = await readJson<{ data: Array<{ eventType: string; version: number }> }>(
      await request('/household/escalation-rules', { token: ownerB.token }),
      200,
    );
    expect(listB.data.find((r) => r.eventType === targetRule.eventType)?.version).toBe(
      targetRule.version,
    );
  });

  it('IT-C1-ACCT-001 cập nhật hồ sơ/tùy chọn tài khoản và thu hồi toàn bộ refresh token trong DB khi đổi mật khẩu', async () => {
    await pool.query(
      `INSERT INTO user_phone_alert_settings (user_id, sms_enabled, call_enabled, phone, registration_id, requested_at)
       VALUES ($1, false, false, '+84900000001', $2, now())
       ON CONFLICT (user_id) DO UPDATE SET phone = '+84900000001'`,
      [ownerA.id, randomUUID()],
    );
    const updatedProfile = await readJson<{ fullName: string; phone: string | null }>(
      await request('/account/profile', {
        method: 'PATCH',
        token: ownerA.token,
        body: { fullName: 'Owner A Updated', phone: '+84901112233' },
      }),
      200,
    );
    expect(updatedProfile).toMatchObject({
      fullName: 'Owner A Updated',
      phone: '+84901112233',
    });
    const syncedPhone = await pool.query<{ phone: string }>(
      'SELECT phone FROM user_phone_alert_settings WHERE user_id = $1',
      [ownerA.id],
    );
    expect(syncedPhone.rows[0]?.phone).toBe('+84901112233');

    const prefs = await readJson<{
      inAppAlerts: boolean;
      soundAlerts: boolean;
      telegramAlerts: boolean;
    }>(
      await request('/account/preferences', {
        method: 'PUT',
        token: ownerA.token,
        body: { inAppAlerts: true, soundAlerts: false, telegramAlerts: false },
      }),
      200,
    );
    expect(prefs).toEqual({ inAppAlerts: true, soundAlerts: false, telegramAlerts: false });

    const beforeSession = await login(ownerA.email);
    const nextPassword = 'C1-new-password-2026!';
    await readJson<{ saved: boolean }>(
      await request('/account/password', {
        method: 'POST',
        token: beforeSession.token,
        body: { currentPassword: PASSWORD, newPassword: nextPassword },
      }),
      200,
    );

    expect(
      (await request('/auth/refresh', { method: 'POST', cookie: beforeSession.cookie, body: {} }))
        .status,
    ).toBe(401);
    expect(
      (
        await request('/auth/login', {
          method: 'POST',
          body: { email: ownerA.email, password: PASSWORD },
        })
      ).status,
    ).toBe(401);
    const relogin = await login(ownerA.email, nextPassword);
    ownerA.token = relogin.token;
    ownerA.cookie = relogin.cookie;
  });

  it('IT-C1-HEALTH-001 cung cấp /health và xác thực /internal/smoke trên PostgreSQL, Auth, Storage và CloudQueue', async () => {
    const health = await readJson<{ status: string; service: string }>(
      await request('/health'),
      200,
    );
    expect(health).toMatchObject({ status: 'ok', service: 'orchestrator' });

    expect((await request('/internal/smoke')).status).toBe(401);
    expect(
      (await request('/internal/smoke', { headers: { 'x-internal-token': 'wrong' } })).status,
    ).toBe(401);

    const smokeOk = await readJson<{
      status: string;
      checks: Record<
        'database' | 'auth' | 'storage' | 'cloudQueue',
        { status: string; detail?: string }
      >;
    }>(await request('/internal/smoke', { headers: { 'x-internal-token': internalToken } }), 200);
    expect(smokeOk.status).toBe('ok');
    expect(smokeOk.checks.database.status).toBe('ok');
    expect(smokeOk.checks.auth).toMatchObject({ status: 'ok', detail: 'provider=jwt' });
    expect(smokeOk.checks.storage.status).toBe('ok');
    expect(smokeOk.checks.cloudQueue).toMatchObject({ status: 'ok', detail: 'mode=bullmq' });
  });

  const allFlags = { m1Face: true, m2aFall: true, m3Fire: true, m4Zone: true, m5Wellness: true };
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

  async function freshHousehold(): Promise<{ owner: Actor; camera: string; slug: string }> {
    const suffix = randomUUID().replaceAll('-', '');
    const owner = await seedActor(`qa-da-${suffix}@example.test`, 'CAREGIVER');
    const slug = `qa_da_${suffix}`;
    const camera = await seedCamera(owner.id, slug);
    return { owner, camera, slug };
  }

  async function flags(owner: Actor, patch: Partial<typeof allFlags> = {}): Promise<void> {
    await readJson(
      await request('/household/ai-modules', {
        method: 'PUT',
        token: owner.token,
        body: { ...allFlags, ...patch },
      }),
      200,
    );
  }

  async function seedEvent(camera: string, track = randomUUID()): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO events (id, camera_id, event_type, priority, source, track_id, dedup_key, detected_at)
      VALUES ($1, $2, 'PERSON_DETECTED', 'P3', 'FRIGATE', $3, $4, now())`,
      [id, camera, track, `qa-da:${id}`],
    );
    return id;
  }

  async function runFace(fixture: Awaited<ReturnType<typeof freshHousehold>>): Promise<string> {
    const track = randomUUID();
    const event = await seedEvent(fixture.camera, track);
    const worker = new FaceRecognitionWorker(
      app!.get(FrigateMediaAdapter),
      app!.get(ConfigService),
      app!.get(AiResultsService),
      undefined,
      app!.get(DatabaseService),
    );
    await worker.process({
      data: {
        eventId: event,
        trackId: track,
        cameraSlug: fixture.slug,
        ownerScopeId: fixture.owner.id,
        collectionVersion: 1,
        imageBase64: jpeg.toString('base64'),
      },
    } as Job<MatchFaceJob, void, string>);
    return event;
  }

  it('PDA-JWT-013 xác minh phản hồi xoay vòng token và token kế nhiệm hoạt động duy nhất trong PostgreSQL', async () => {
    const { owner } = await freshHousehold();
    const responses = await Promise.all(
      [0, 1].map(() =>
        request('/auth/refresh', {
          method: 'POST',
          cookie: owner.cookie,
          body: {},
        }),
      ),
    );
    expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
    const winner = responses.find((response) => response.status === 200)!;
    const tokens = await readJson<{ accessToken: string }>(winner, 200);
    expect(tokens.accessToken).toEqual(expect.any(String));
    expect(tokens.accessToken.length).toBeGreaterThan(0);
    const successorCookie = (winner.headers.get('set-cookie') ?? '').split(';')[0];
    expect(successorCookie).toMatch(/^camerai_refresh=.+/);
    expect(successorCookie).not.toBe(owner.cookie);
    const rows = (
      await pool.query(
        `SELECT id, revoked_at, replaced_by_token_id FROM auth_refresh_tokens WHERE user_id=$1`,
        [owner.id],
      )
    ).rows;
    expect(rows).toHaveLength(2);
    const active = rows.filter((row) => row.revoked_at === null);
    expect(active).toHaveLength(1);
    expect(rows.find((row) => row.revoked_at !== null).replaced_by_token_id).toBe(active[0].id);
    expect(
      (await request('/auth/refresh', { method: 'POST', cookie: owner.cookie, body: {} })).status,
    ).toBe(401);
    expect(
      await readJson(await request('/auth/me', { token: tokens.accessToken }), 200),
    ).toMatchObject({ id: owner.id });
    expect(
      (await request('/auth/refresh', { method: 'POST', cookie: successorCookie, body: {} }))
        .status,
    ).toBe(200);
  });

  it('PDA-RBAC-007 thu hồi quyền truy cập danh sách camera, chi tiết, zones, clip URL và live URL mới của phiên hiện có', async () => {
    // Giữ cửa sổ cache mang tính xác định; các transaction database, HTTP và timer vẫn chạy thực.
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      const fixture = await freshHousehold();
      const viewer = await seedActor(
        `qa-view-${randomUUID()}@example.test`,
        'VIEWER',
        fixture.owner.id,
      );
      const event = await seedEvent(fixture.camera);
      await pool.query(
        `INSERT INTO event_media (event_id,media_type,bucket,object_key,content_type,duration_ms)
      VALUES ($1,'CLIP','qa-da','qa-da/clip.mp4','video/mp4',1000)`,
        [event],
      );
      const grant = (grants: object[]) =>
        request(`/household/members/${viewer.id}/cameras`, {
          method: 'PUT',
          token: fixture.owner.token,
          body: { grants },
        });
      expect(
        (await grant([{ cameraId: fixture.camera, canLive: true, canPlayback: true }])).status,
      ).toBe(200);
      const paths = [
        `/cameras/${fixture.camera}`,
        `/cameras/${fixture.camera}/zones`,
        `/events/${event}/media`,
        `/cameras/${fixture.camera}/debug-stream`,
      ];
      for (const path of paths)
        expect((await request(path, { token: viewer.token })).status).toBe(200);
      const unaffected = await seedActor(
        `qa-unaffected-${randomUUID()}@example.test`,
        'VIEWER',
        fixture.owner.id,
      );
      expect(
        (
          await request(`/household/members/${unaffected.id}/cameras`, {
            method: 'PUT',
            token: fixture.owner.token,
            body: { grants: [{ cameraId: fixture.camera, canLive: true, canPlayback: true }] },
          })
        ).status,
      ).toBe(200);
      const before = await readJson<{ data: Array<{ id: string }> }>(
        await request('/cameras', { token: viewer.token }),
        200,
      );
      expect(before.data.map((c) => c.id)).toContain(fixture.camera);
      expect((await grant([])).status).toBe(200);
      expect(
        (await pool.query('SELECT * FROM camera_access_grants WHERE user_id=$1', [viewer.id])).rows,
      ).toHaveLength(0);
      const after = await readJson<{ data: Array<{ id: string }> }>(
        await request('/cameras', { token: viewer.token }),
        200,
      );
      expect(after.data.map((c) => c.id)).not.toContain(fixture.camera);
      for (const path of paths) {
        const response = await request(path, { token: viewer.token });
        expect({ path, status: response.status }).toEqual({ path, status: 403 });
        expect(await response.text()).not.toContain('storage.example.test');
      }
      const debugPath = `/cameras/${fixture.camera}/debug-stream`;
      const repeated = await Promise.all(
        [0, 1, 2].map(() => request(debugPath, { token: viewer.token })),
      );
      expect(repeated.map((response) => response.status)).toEqual([403, 403, 403]);
      expect((await request(debugPath, { token: unaffected.token })).status).toBe(200);
      expect(
        (await grant([{ cameraId: fixture.camera, canLive: true, canPlayback: true }])).status,
      ).toBe(200);
      for (const path of paths)
        expect((await request(path, { token: viewer.token })).status).toBe(200);
    } finally {
      clock.mockRestore();
    }
  });

  it('PDA-AI-005 cô lập các cờ (flag) hộ gia đình và xử lý M1 giữa hai hộ gia đình đã migrate', async () => {
    const a = await freshHousehold(),
      b = await freshHousehold();
    await flags(a.owner, { m1Face: false });
    const before = inferenceCalls.face;
    await runFace(a);
    expect(inferenceCalls.face).toBe(before);
    const eventB = await runFace(b);
    expect(inferenceCalls.face).toBe(before + 1);
    expect(
      (await pool.query('SELECT ai_results FROM events WHERE id=$1', [eventB])).rows[0].ai_results,
    ).not.toEqual([]);
    const settingsB = await readJson(
      await request('/household/ai-modules', { token: b.owner.token }),
      200,
    );
    expect(settingsB).toMatchObject(allFlags);
  });

  it('PDA-AI-006 PDA-AI-006-02 chặn suy luận M1 mới và kết quả DB khi tắt, sau đó xử lý job mới sau khi bật lại', async () => {
    const fixture = await freshHousehold();
    const before = inferenceCalls.face;
    const first = await runFace(fixture);
    expect(inferenceCalls.face).toBe(before + 1);
    expect(
      (await pool.query('SELECT ai_results FROM events WHERE id=$1', [first])).rows[0].ai_results,
    ).not.toEqual([]);
    await flags(fixture.owner, { m1Face: false });
    const disabled = await runFace(fixture);
    expect(inferenceCalls.face).toBe(before + 1);
    expect(
      (await pool.query('SELECT ai_results FROM events WHERE id=$1', [disabled])).rows[0]
        .ai_results,
    ).toEqual([]);
    await flags(fixture.owner);
    const resumed = await runFace(fixture);
    expect(inferenceCalls.face).toBe(before + 2);
    expect(
      (await pool.query('SELECT ai_results FROM events WHERE id=$1', [resumed])).rows[0].ai_results,
    ).not.toEqual([]);
  });

  it('PDA-AI-007 kiểm soát pose consumer thực và trình đánh giá HTTP bằng cờ M2a đã lưu của hộ gia đình', async () => {
    const fixture = await freshHousehold();
    const config = app!.get(ConfigService);
    const coordinator = new FallIncidentCoordinator(
      config,
      new RestAreaEvaluator(app!.get(ZonesRepository)),
      new PoseInferenceAdapter(config),
      new FallIncidentRepository(pool),
      app!.get(AiResultsService),
      app!.get(MediaService),
    );
    const consumer = new PoseFrameConsumer(config, new CamerasRepository(pool), coordinator);
    const send = async (): Promise<void> => {
      const at = Date.now() / 1000;
      const header = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          cameraSlug: fixture.slug,
          sourceSessionId: 'qa-da-pose',
          frameId: randomUUID(),
          frameTimestamp: at,
          frameWidth: 640,
          frameHeight: 480,
          persons: [
            {
              trackId: randomUUID(),
              observedAt: at,
              boundingBox: { x: 0.1, y: 0.1, width: 0.4, height: 0.8 },
            },
          ],
        }),
      );
      const length = Buffer.alloc(4);
      length.writeUInt32BE(header.length);
      await consumer.handlePoseFrame(Buffer.concat([length, header, jpeg]));
    };
    try {
      const before = inferenceCalls.pose;
      await send();
      expect(inferenceCalls.pose).toBe(before + 1);
      await flags(fixture.owner, { m2aFall: false });
      await send();
      expect(inferenceCalls.pose).toBe(before + 1);
      await flags(fixture.owner);
      await send();
      expect(inferenceCalls.pose).toBe(before + 2);
    } finally {
      consumer.onModuleDestroy();
    }
  });

  it('PDA-AI-008 PDA-AI-008-02 chặn xử lý phát hiện cháy thực trước khi suy luận và tiếp tục với khung hình mới khi bật lại', async () => {
    const fixture = await freshHousehold();
    const config = app!.get(ConfigService),
      fire = new FireConfig(config),
      telemetry = new FireTelemetry(fire);
    const processor = new FireProcessorService(
      fire,
      new FireAiClient(config, fire),
      new FireIncidentsRepository(app!.get(DatabaseService)),
      app!.get(MediaService),
      app!.get(EventsService),
      telemetry,
    );
    const send = () =>
      processor.process({
        header: {
          schemaVersion: 1,
          cameraSlug: fixture.slug,
          sourceSessionId: randomUUID(),
          frameId: randomUUID(),
          frameTimestamp: new Date().toISOString(),
          frameWidth: 640,
          frameHeight: 480,
        },
        image: jpeg,
      });
    try {
      const before = inferenceCalls.fire;
      await send();
      expect(inferenceCalls.fire).toBe(before + 1);
      await flags(fixture.owner, { m3Fire: false });
      await send();
      expect(inferenceCalls.fire).toBe(before + 1);
      expect(
        (await pool.query('SELECT * FROM fire_incidents WHERE camera_id=$1', [fixture.camera]))
          .rows,
      ).toHaveLength(0);
      await flags(fixture.owner);
      await send();
      expect(inferenceCalls.fire).toBe(before + 2);
      expect(telemetry.counters.staleFrames).toBe(0);
      expect(telemetry.counters.processedFrames).toBe(2);
      expect(telemetry.counters.processingErrors).toBe(0);
    } finally {
      processor.onModuleDestroy();
    }
  });

  it('PDA-AI-009 ngăn ghi nhận M4 khi tắt, giữ nguyên polygon và khôi phục xử lý vùng cấm (restricted-zone)', async () => {
    const fixture = await freshHousehold();
    const polygon = [
      [0, 0],
      [1, 0],
      [0, 1],
    ];
    const zone = (
      await pool.query(
        `INSERT INTO zones (camera_id,name,slug,zone_type,polygon,min_dwell_seconds)
      VALUES ($1,'QA zone','qa_zone','RESTRICTED',$2::jsonb,0) RETURNING id`,
        [fixture.camera, JSON.stringify(polygon)],
      )
    ).rows[0];
    await pool.query(
      "UPDATE camera_frigate_settings SET sync_status='SYNCED',applied_version=config_version WHERE camera_id=$1",
      [fixture.camera],
    );
    const config = app!.get(ConfigService);
    const consumer = new MqttConsumerService(
      config,
      app!.get(EventsRepository),
      app!.get(EventMediaRepository),
      app!.get(MediaService),
      new FrigateDetectionTrackerService(config),
      new ZoneResultProducerService(app!.get(AiResultsService)),
      undefined,
      new ZoneScheduleService(),
    );
    const send = async (): Promise<Record<string, unknown>> => {
      const track = randomUUID(),
        now = Date.now() / 1000;
      await consumer.handleMessage(
        'frigate/events',
        Buffer.from(
          JSON.stringify({
            type: 'new',
            before: null,
            after: {
              id: track,
              camera: fixture.slug,
              label: 'person',
              score: 0.9,
              top_score: 0.9,
              frame_time: now,
              start_time: now,
              current_zones: ['qa_zone'],
              entered_zones: ['qa_zone'],
              has_snapshot: false,
              has_clip: false,
            },
          }),
        ),
      );
      const rows = (
        await pool.query('SELECT event_type,ai_results FROM events WHERE track_id=$1', [track])
      ).rows;
      expect(rows).toHaveLength(1);
      return rows[0];
    };
    expect(await send()).toMatchObject({ event_type: 'RESTRICTED_ZONE' });
    await flags(fixture.owner, { m4Zone: false });
    expect(await send()).toEqual({ event_type: 'PERSON_DETECTED', ai_results: [] });
    expect(
      (await pool.query('SELECT polygon FROM zones WHERE id=$1', [zone.id])).rows[0].polygon,
    ).toEqual(polygon);
    await flags(fixture.owner);
    const resumed = await send();
    expect(resumed.event_type).toBe('RESTRICTED_ZONE');
    expect(resumed.ai_results).toEqual(
      expect.arrayContaining([expect.objectContaining({ module: 'M4_ZONE' })]),
    );
  });

  it('PDA-AI-010 PDA-AI-010-02 chặn bằng chứng wellness từ camera khi tắt, giữ nguyên CRUD lịch trình và nhận bằng chứng mới sau khi bật lại', async () => {
    const fixture = await freshHousehold();
    const resident = await seedActor(
      `qa-res-${randomUUID()}@example.test`,
      'VIEWER',
      fixture.owner.id,
    );
    const face = (
      await pool.query(
        `INSERT INTO known_faces (owner_user_id,linked_user_id,person_name,provider,embedding,embedding_dim)
      VALUES ($1,$2,'QA resident','LOCAL',$3,1) RETURNING id`,
        [fixture.owner.id, resident.id, Buffer.alloc(4)],
      )
    ).rows[0];
    await pool.query(
      'UPDATE users SET telegram_user_id=100001,telegram_chat_id=100001,telegram_linked_at=now() WHERE id=$1',
      [resident.id],
    );
    const track = randomUUID(),
      identity = await seedEvent(fixture.camera, track);
    await pool.query(
      "UPDATE events SET person_status='KNOWN',matched_known_face_id=$2 WHERE id=$1",
      [identity, face.id],
    );
    // Bản ghi nhận dạng M1 đã xác minh trước đó cho phép source adapter thực lưu các quan sát/hiện diện.
    await pool.query(
      `INSERT INTO resident_wellness_track_links
      (camera_id,source_session_id,track_id,owner_user_id,resident_user_id,known_face_id,identity_event_id,observed_at,valid_until)
      VALUES ($1,'qa-da-wellness',$2,$3,$4,$5,$6,now()-interval '1 second',now()+interval '30 seconds')`,
      [fixture.camera, track, fixture.owner.id, resident.id, face.id, identity],
    );
    const wellness = app!.get(WellnessService),
      source = app!.get(WellnessSourceAdapter);
    const actor = {
      sub: fixture.owner.id,
      email: fixture.owner.email,
      role: 'CAREGIVER' as const,
      tokenType: 'access' as const,
      jti: randomUUID(),
    };
    const send = () =>
      source.acceptFrame({
        camera: fixture.slug,
        objects: [
          {
            id: track,
            label: 'person',
            isMoving: true,
            observedAt: Date.now() / 1000,
            sourceSessionId: 'qa-da-wellness',
            box: [0.1, 0.1, 0.4, 0.8],
          },
        ],
      });
    const count = async (): Promise<number> =>
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM resident_wellness_source_evidence WHERE camera_id=$1',
          [fixture.camera],
        )
      ).rows[0].n;
    const observations = async (): Promise<number> =>
      (
        await pool.query(
          'SELECT count(*)::int AS n FROM resident_wellness_observations WHERE camera_id=$1',
          [fixture.camera],
        )
      ).rows[0].n;
    await send();
    expect(await count()).toBe(1);
    expect(await observations()).toBe(1);
    await flags(fixture.owner, { m5Wellness: false });
    await send();
    expect(await count()).toBe(1);
    expect(await observations()).toBe(1);
    const schedule = await wellness.createSchedule(actor, {
      residentUserId: resident.id,
      checkAt: '09:00',
      cameraIds: [fixture.camera],
    });
    expect((await wellness.listSchedules(actor)).map((s) => s.id)).toContain(schedule.id);
    await flags(fixture.owner);
    await send();
    expect(await count()).toBe(2);
    expect(await observations()).toBe(2);
  });

  it('PDA-AI-012 hủy bỏ kết quả M1 đang xử lý dở (in-flight) sau khi commit tắt cờ và bảo toàn bằng chứng đã lưu trước đó', async () => {
    const fixture = await freshHousehold();
    const beforeEvent = await runFace(fixture);
    const stored = (await pool.query('SELECT ai_results FROM events WHERE id=$1', [beforeEvent]))
      .rows[0].ai_results;
    let release!: () => void;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    releaseFace = new Promise<void>((resolve) => {
      release = resolve;
    });
    const arrived = new Promise<void>((resolve) => {
      faceArrived = resolve;
    });
    const pending = runFace(fixture);
    try {
      await Promise.race([
        arrived,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('M1 HTTP barrier timed out')), 5000);
        }),
      ]);
      await flags(fixture.owner, { m1Face: false });
      release();
      const event = await pending;
      expect(
        (await pool.query('SELECT ai_results FROM events WHERE id=$1', [event])).rows[0].ai_results,
      ).toEqual([]);
      const calls = inferenceCalls.face;
      const after = await runFace(fixture);
      expect(inferenceCalls.face).toBe(calls);
      expect(
        (await pool.query('SELECT ai_results FROM events WHERE id=$1', [after])).rows[0].ai_results,
      ).toEqual([]);
      expect(
        (await pool.query('SELECT ai_results FROM events WHERE id=$1', [beforeEvent])).rows[0]
          .ai_results,
      ).toEqual(stored);
    } finally {
      release();
      try {
        await pending;
      } finally {
        clearTimeout(timeout);
        releaseFace = undefined;
        faceArrived = undefined;
      }
    }
  });

  it('PDA-AI-014 ghi nhận tác nhân và thay đổi cờ chính xác vào bảng audit trong khi vẫn giữ nguyên dữ liệu sự kiện lịch sử', async () => {
    const fixture = await freshHousehold();
    const event = await seedEvent(fixture.camera);
    const history = (await pool.query('SELECT * FROM events WHERE id=$1', [event])).rows[0];
    const changed = { ...allFlags, m1Face: false, m3Fire: false };
    await flags(fixture.owner, changed);
    const audit = (
      await pool.query(
        "SELECT actor_user_id,entity_id,metadata FROM audit_logs WHERE actor_user_id=$1 AND action='HOUSEHOLD_AI_MODULES_UPDATED'",
        [fixture.owner.id],
      )
    ).rows;
    expect(audit).toEqual([
      { actor_user_id: fixture.owner.id, entity_id: fixture.owner.id, metadata: changed },
    ]);
    expect((await pool.query('SELECT * FROM events WHERE id=$1', [event])).rows[0]).toEqual(
      history,
    );
  });

  it('IT-C1-028 từ chối cài đặt AI không hợp lệ mà không ghi một phần vào DB hay tạo bản ghi audit', async () => {
    const fixture = await freshHousehold();
    await flags(fixture.owner);
    const before = (
      await pool.query('SELECT * FROM household_ai_module_settings WHERE owner_user_id=$1', [
        fixture.owner.id,
      ])
    ).rows;
    for (const body of [
      { ...allFlags, m1Face: 'false' },
      { ...allFlags, m3Fire: null },
      { m1Face: false },
    ]) {
      expect(
        (
          await request('/household/ai-modules', {
            method: 'PUT',
            token: fixture.owner.token,
            body,
          })
        ).status,
      ).toBe(400);
    }
    expect(
      (
        await pool.query('SELECT * FROM household_ai_module_settings WHERE owner_user_id=$1', [
          fixture.owner.id,
        ])
      ).rows,
    ).toEqual(before);
    expect(
      (
        await pool.query(
          "SELECT id FROM audit_logs WHERE actor_user_id=$1 AND action='HOUSEHOLD_AI_MODULES_UPDATED'",
          [fixture.owner.id],
        )
      ).rows,
    ).toHaveLength(1);
  });

  it('IT-C1-COG-001 xác thực proxy Cognito /auth/cognito-token, cô lập /users theo hộ gia đình và /internal/smoke với Cognito/SQS', async () => {
    const userPoolId = 'ap-southeast-1_C1IntPool';
    const issuer = `https://cognito-idp.ap-southeast-1.amazonaws.com/${userPoolId}`;
    const sysSub = randomUUID();
    const adminASub = randomUUID();
    const adminBSub = randomUUID();

    await pool.query('UPDATE users SET cognito_issuer = $2, cognito_sub = $3 WHERE id = $1', [
      sysAdmin.id,
      issuer,
      sysSub,
    ]);
    await pool.query(
      `INSERT INTO users (email, full_name, role, cognito_issuer, cognito_sub, cognito_email)
       VALUES ($1::citext, 'Household Admin A', 'ADMIN', $2, $3, $1::text),
              ($4::citext, 'Household Admin B', 'ADMIN', $2, $5, $4::text)`,
      ['c1-hh-admin-a@example.test', issuer, adminASub, 'c1-hh-admin-b@example.test', adminBSub],
    );
    await pool.query("UPDATE cloud_transport_mode SET mode = 'sqs' WHERE singleton");

    const cognitoSettings = {
      DATABASE_URL: databaseUrl,
      AUTH_PROVIDER: 'cognito',
      COGNITO_USER_POOL_ID: userPoolId,
      COGNITO_CLIENT_ID: 'c1-int-client',
      COGNITO_DOMAIN: 'https://cognito.example.test',
      INTERNAL_SERVICE_TOKEN: internalToken,
      STORAGE_PROVIDER: 's3',
      S3_BUCKET: 'c1-integration-bucket',
      MINIO_ENDPOINT: 'http://127.0.0.1:1',
      MINIO_ROOT_PASSWORD: 'isolated-fixture',
      AWS_REGION: 'ap-southeast-1',
      FACE_JOB_TRANSPORT: 'sqs',
      NOTIFICATION_DRIVER: 'sqs',
      APPLICATION_RESULTS_CONSUMER_ENABLED: 'true',
      FACE_JOBS_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/399363133443/face-jobs',
      NOTIFICATION_JOBS_QUEUE_URL:
        'https://sqs.ap-southeast-1.amazonaws.com/399363133443/notification-jobs',
      APPLICATION_RESULTS_QUEUE_URL:
        'https://sqs.ap-southeast-1.amazonaws.com/399363133443/results',
    };

    const verifierSpy = jest.spyOn(CognitoVerifierService.prototype, 'verifyAccessToken');
    verifierSpy.mockImplementation(async (token) => {
      const subMap: Record<string, string> = {
        'sys-tok': sysSub,
        'hh-a-tok': adminASub,
        'hh-b-tok': adminBSub,
      };
      return { iss: issuer, sub: subMap[token] ?? randomUUID() } as Awaited<
        ReturnType<CognitoVerifierService['verifyAccessToken']>
      >;
    });
    const cognitoSendSpy = jest
      .spyOn(CognitoIdentityProviderClient.prototype, 'send')
      .mockImplementation(async (cmd: unknown) => {
        const input = (cmd as { input?: { AuthParameters?: { USERNAME?: string } } }).input;
        if (input?.AuthParameters?.USERNAME === 'locked@example.test') {
          throw new TooManyRequestsException({ $metadata: {}, message: 'Rate exceeded' });
        }
        return {
          AuthenticationResult: {
            AccessToken: 'cog-access',
            IdToken: 'cog-id',
            RefreshToken: 'cog-refresh',
            ExpiresIn: 3600,
            TokenType: 'Bearer',
          },
        } as never;
      });
    const sqsSendSpy = jest.spyOn(SQSClient.prototype, 'send').mockResolvedValue({
      Attributes: { QueueArn: 'arn:aws:sqs:ap-southeast-1:399363133443:results' },
    } as never);
    const origFetch = globalThis.fetch;
    const jwksRedirectSpy = jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (typeof input === 'string' && input.startsWith(`${issuer}/.well-known/jwks.json`)) {
        return origFetch(`${stubBaseUrl}/.well-known/jwks.json`, init);
      }
      return origFetch(input, init);
    });

    let cogApp: INestApplication | undefined;
    try {
      const cogModule = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({
            isGlobal: true,
            ignoreEnvFile: true,
            ignoreEnvVars: true,
            load: [() => cognitoSettings],
          }),
          DatabaseModule,
          StorageModule,
          AuthModule,
          HealthModule,
        ],
      })
        .overrideProvider(STORAGE_SERVICE)
        .useValue(createMemoryStorage())
        .compile();

      cogApp = cogModule.createNestApplication({ logger: false });
      cogApp.setGlobalPrefix('api/v1');
      cogApp.useGlobalPipes(
        new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
      );
      await cogApp.listen(0, '127.0.0.1');
      const cogOrigin = `${await cogApp.getUrl()}/api/v1`;
      const callCog = (
        path: string,
        method = 'GET',
        body?: object,
        token = 'hh-a-tok',
        headers = {},
      ) =>
        origFetch(cogOrigin + path, {
          method,
          body: body ? JSON.stringify(body) : undefined,
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            ...headers,
          },
          signal: AbortSignal.timeout(5000),
        });

      const tokOk = await readJson<{ access_token: string }>(
        await callCog('/auth/cognito-token', 'POST', {
          username: 'Owner@Example.test',
          password: 'Password@123',
          clientId: 'c1-int-client',
        }),
        200,
      );
      expect(tokOk.access_token).toBe('cog-access');
      expect(
        (
          await callCog('/auth/cognito-token', 'POST', {
            username: 'locked@example.test',
            password: 'Password@123',
            clientId: 'c1-int-client',
          })
        ).status,
      ).toBe(423);
      expect(
        (
          await callCog('/auth/cognito-token', 'POST', {
            username: 'Owner@Example.test',
            password: 'Password@123',
            clientId: 'unknown-client',
          })
        ).status,
      ).toBe(400);

      // Cô lập hộ gia đình trên /users: Admin B tạo memberB, Admin A không thể xem hay chỉnh sửa memberB hoặc sysAdmin.
      const memberB = await readJson<{ id: string }>(
        await callCog(
          '/users',
          'POST',
          {
            email: 'c1-hh-b-viewer@example.test',
            fullName: 'HH B Viewer',
            role: 'VIEWER',
            cognitoSub: randomUUID(),
          },
          'hh-b-tok',
        ),
        201,
      );
      const listA = await readJson<{ data: Array<{ id: string }> }>(
        await callCog('/users?pageSize=100', 'GET', undefined, 'hh-a-tok'),
        200,
      );
      expect(listA.data.map((u) => u.id)).not.toContain(memberB.id);
      expect(listA.data.map((u) => u.id)).not.toContain(sysAdmin.id);
      expect(
        (await callCog(`/users/${memberB.id}/role`, 'PATCH', { role: 'CAREGIVER' }, 'hh-a-tok'))
          .status,
      ).toBe(404);
      expect(
        (await callCog(`/users/${sysAdmin.id}/role`, 'PATCH', { role: 'VIEWER' }, 'hh-a-tok'))
          .status,
      ).toBe(404);

      const smokeCognito = await readJson<{
        status: string;
        checks: Record<
          'auth' | 'cloudQueue' | 'database' | 'storage',
          { status: string; detail?: string }
        >;
      }>(
        await origFetch(`${cogOrigin}/internal/smoke`, {
          headers: { 'x-internal-token': internalToken },
        }),
        200,
      );
      expect(smokeCognito.status).toBe('ok');
      expect(smokeCognito.checks.auth).toEqual({
        status: 'ok',
        detail: 'provider=cognito,jwksKeys=1',
      });
      expect(smokeCognito.checks.cloudQueue).toEqual({
        status: 'ok',
        detail: 'mode=sqs,consumer=true',
      });

      jwksHealthy = false;
      const smokeDegraded = await readJson<{
        status: string;
        checks: { auth: { status: string } };
      }>(
        await origFetch(`${cogOrigin}/internal/smoke`, {
          headers: { 'x-internal-token': internalToken },
        }),
        503,
      );
      expect(smokeDegraded.status).toBe('degraded');
      expect(smokeDegraded.checks.auth.status).toBe('error');
    } finally {
      jwksHealthy = true;
      jwksRedirectSpy.mockRestore();
      sqsSendSpy.mockRestore();
      cognitoSendSpy.mockRestore();
      verifierSpy.mockRestore();
      await pool.query("UPDATE cloud_transport_mode SET mode = 'bullmq' WHERE singleton");
      await cogApp?.close();
    }
  });
});
