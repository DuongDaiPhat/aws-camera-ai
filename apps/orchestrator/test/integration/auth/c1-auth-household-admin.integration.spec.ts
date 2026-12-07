import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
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
import { AuthModule } from '../../../src/auth/auth.module';
import type { UserRole } from '../../../src/auth/auth.types';
import { CognitoVerifierService } from '../../../src/auth/cognito-verifier.service';
import { DatabaseModule, PG_POOL } from '../../../src/database/database.module';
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

describe('Cluster 1 integration with migrated PostgreSQL 16', () => {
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

  it('IT-C1-ADMIN-001 enforces ADMIN RBAC and returns aggregated overview, non-admin resources, and service diagnostics from PostgreSQL', async () => {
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

  it('IT-C1-ADMIN-002 queries PostgreSQL audit_logs with SQL filters and redacts sensitive keys inside nested JSONB arrays', async () => {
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

  it('IT-C1-ADMIN-003 enforces PostgreSQL FOR UPDATE row locks so concurrent admin cross-suspensions never leave zero active admins', async () => {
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

    // Real concurrent cross-suspension race between the only 2 active ADMINs:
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

    // Repository-level defense in depth refuses suspending the sole remaining active ADMIN.
    const adminRepo = app!.get(AdminRepository);
    await expect(adminRepo.updateUserActiveStatus(survivorId, survivorId, false)).resolves.toEqual({
      status: 'last_admin',
    });

    // Reactivate both admins cleanly for remaining tests.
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

  it('IT-C1-ADMIN-004 persists household quotas, resource limits, and system settings with immediate in-transaction readback', async () => {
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

  it('IT-C1-HH-001 creates household camera/settings, isolates two households, and blocks Viewer role', async () => {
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

  it('IT-C1-HH-002 manages local Viewer members, blocks cross-household camera grants, and revokes DB sessions on removal', async () => {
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

  it('IT-C1-HH-003 manages emergency contacts, rejects duplicate priority 23505 (409), and isolates across households', async () => {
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

  it('IT-C1-HH-004 updates household escalation rules with optimistic version locking and household isolation', async () => {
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

  it('IT-C1-ACCT-001 updates account profile/preferences and revokes all refresh tokens in DB on password change', async () => {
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

  it('IT-C1-HEALTH-001 exposes /health and validates /internal/smoke across PostgreSQL, Auth, Storage, and CloudQueue', async () => {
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

  it('IT-C1-COG-001 validates Cognito /auth/cognito-token proxy, household-scoped /users isolation, and Cognito/SQS /internal/smoke', async () => {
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

      // Household isolation on /users: Admin B creates memberB, Admin A cannot see or mutate memberB or sysAdmin.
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
