import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { hash } from 'argon2';
import cookieParser from 'cookie-parser';
import { Pool } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { AuthModule } from '../../../src/auth/auth.module';
import type { UserRole } from '../../../src/auth/auth.types';
import { DatabaseModule, PG_POOL } from '../../../src/database/database.module';
import { EscalationModule } from '../../../src/escalation/escalation.module';
import { EventsModule } from '../../../src/events/events.module';
import { EventsRepository } from '../../../src/events/events.repository';
import { EventsService } from '../../../src/events/events.service';
import { MediaModule } from '../../../src/media/media.module';
import { NotificationRegistrationProvider } from '../../../src/notification-cloud/notification-registration.provider';
import { StorageModule } from '../../../src/storage/storage.module';

const PASSWORD = 'C4-events-qa-password!';

interface Actor {
  id: string;
  email: string;
  token: string;
}

interface HttpOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  token?: string;
  body?: object;
}

async function expectStatusJson<T>(response: Response, status: number): Promise<T> {
  expect(response.status).toBe(status);
  return (await response.json()) as T;
}

describe('IT-DB-001 Events DB, Filters, Stats, SOS & Confirm/Close integration (PostgreSQL 16)', () => {
  jest.setTimeout(120_000);

  let postgres: StartedTestContainer | undefined;
  let app: INestApplication | undefined;
  let pool: Pool;
  let origin: string;
  let eventsRepository: EventsRepository;
  let eventsService: EventsService;
  let passwordHash: string;

  let sysAdmin: Actor;
  let caregiverA: Actor;
  let adminA: Actor;
  let viewerA: Actor;
  let viewerAUngranted: Actor;
  let inactiveCaregiverA: Actor;
  let caregiverB: Actor;

  let cameraA1: string;
  let cameraA2: string;
  let cameraB1: string;
  let zoneA1: string;

  beforeAll(async () => {
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'events_integration',
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'isolated-events-fixture',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();

    const example = parseEnv(
      await readFile(resolve(__dirname, '../../../../../.env.example'), 'utf8'),
    );
    const databaseUrl = `postgresql://postgres:isolated-events-fixture@${postgres.getHost()}:${postgres.getMappedPort(5432)}/events_integration`;
    const settings = {
      ...example,
      DATABASE_URL: databaseUrl,
      AUTH_PROVIDER: 'jwt',
      JWT_SECRET: randomUUID(),
      JWT_ACCESS_TTL: '3600',
      JWT_REFRESH_TTL: '7200',
      MINIO_ENDPOINT: 'http://127.0.0.1:9000',
      MINIO_ROOT_USER: 'events-qa',
      MINIO_ROOT_PASSWORD: 'events-qa-password',
      STORAGE_BUCKET: 'events-qa-bucket',
      STORAGE_PROVIDER: 'minio',
      INTERNAL_SERVICE_TOKEN: randomUUID(),
      TELEGRAM_ENABLED: 'false',
      SENDER_DRY_RUN: 'true',
      APPLICATION_RESULTS_CONSUMER_ENABLED: 'false',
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
        AuthModule,
        StorageModule,
        MediaModule,
        EscalationModule,
        EventsModule,
      ],
    })
      .overrideProvider(NotificationRegistrationProvider)
      .useValue({
        register: jest.fn().mockResolvedValue(undefined),
        confirmed: jest.fn().mockResolvedValue(false),
      })
      .compile();

    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );

    pool = app.get<Pool>(PG_POOL);
    const migrationsDir = resolve(__dirname, '../../../../../db/migrations');
    for (const file of (await readdir(migrationsDir))
      .filter((name) => name.endsWith('.sql'))
      .sort()) {
      await pool.query(await readFile(resolve(migrationsDir, file), 'utf8'));
    }

    await app.listen(0, '127.0.0.1');
    origin = `${await app.getUrl()}/api/v1`;
    eventsRepository = app.get(EventsRepository);
    eventsService = app.get(EventsService);
    passwordHash = await hash(PASSWORD);

    sysAdmin = await seedActor('admin@camerai.local', 'ADMIN', 'System Admin');
    caregiverA = await seedActor('caregiver-a@example.test', 'CAREGIVER', 'Caregiver A');
    adminA = await seedActor('admin-a@example.test', 'ADMIN', 'Admin A', caregiverA.id);
    viewerA = await seedActor('viewer-a@example.test', 'VIEWER', 'Viewer A', caregiverA.id);
    viewerAUngranted = await seedActor(
      'viewer-ungranted@example.test',
      'VIEWER',
      'Viewer Ungranted',
      caregiverA.id,
    );
    inactiveCaregiverA = await seedActor(
      'inactive-a@example.test',
      'CAREGIVER',
      'Inactive Caregiver A',
      caregiverA.id,
      false,
    );
    caregiverB = await seedActor('caregiver-b@example.test', 'CAREGIVER', 'Caregiver B');

    cameraA1 = await seedCamera(caregiverA.id, 'ev_cam_a1', 'Living Room A', 'ONLINE');
    cameraA2 = await seedCamera(caregiverA.id, 'ev_cam_a2', 'Kitchen A', 'OFFLINE');
    cameraB1 = await seedCamera(caregiverB.id, 'ev_cam_b1', 'Hallway B', 'ONLINE');

    await pool.query(
      'INSERT INTO camera_access_grants(user_id, camera_id, can_live, can_playback) VALUES ($1, $2, true, true)',
      [viewerA.id, cameraA1],
    );

    const zoneRes = await pool.query<{ id: string }>(
      `INSERT INTO zones(camera_id, name, slug, zone_type, polygon)
       VALUES ($1, 'Restricted Stove', 'restricted_stove', 'RESTRICTED', $2)
       RETURNING id`,
      [
        cameraA1,
        JSON.stringify([
          [0, 0],
          [0.5, 0],
          [0.5, 0.5],
        ]),
      ],
    );
    zoneA1 = zoneRes.rows[0].id;
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await postgres?.stop();
    }
  });

  function request(path: string, options: HttpOptions = {}): Promise<Response> {
    const { method = 'GET', token, body } = options;
    return fetch(`${origin}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  }

  async function seedActor(
    email: string,
    role: UserRole,
    fullName: string,
    householdOwnerId?: string,
    isActive = true,
  ): Promise<Actor> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users(email, password_hash, full_name, role, household_owner_id, is_active)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [email, passwordHash, fullName, role, householdOwnerId ?? null, isActive],
    );
    let token = '';
    if (isActive) {
      const loginRes = await request('/auth/login', {
        method: 'POST',
        body: { email, password: PASSWORD },
      });
      const tokens = await expectStatusJson<{ accessToken: string }>(loginRes, 200);
      token = tokens.accessToken;
    }
    return { id: rows[0].id, email, token };
  }

  async function seedCamera(
    ownerUserId: string,
    slug: string,
    name: string,
    status: 'ONLINE' | 'OFFLINE',
  ): Promise<string> {
    const { rows: devices } = await pool.query<{ id: string }>(
      `INSERT INTO devices(owner_user_id, name, device_type, status)
       VALUES ($1, $2, 'EDGE_GATEWAY', $3)
       RETURNING id`,
      [ownerUserId, `${slug}_gw`, status],
    );
    const { rows: cameras } = await pool.query<{ id: string }>(
      `INSERT INTO cameras(device_id, name, slug, rtsp_url, is_enabled)
       VALUES ($1, $2, $3, $4, true)
       RETURNING id`,
      [devices[0].id, name, slug, `rtsp://127.0.0.1:8554/${slug}`],
    );
    await pool.query(
      `INSERT INTO camera_sources(camera_id, source_type, rtsp_url, status)
       VALUES ($1, 'RTSP', $2, $3)`,
      [cameras[0].id, `rtsp://127.0.0.1:8554/${slug}`, status],
    );
    return cameras[0].id;
  }

  async function insertEvent(params: {
    cameraId: string;
    zoneId?: string | null;
    eventType: string;
    status: string;
    priority: string;
    detectedAt: Date;
    isFalseAlarm?: boolean;
    confidence?: number | null;
    aiResults?: unknown[];
  }): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO events(
         camera_id, zone_id, event_type, status, priority, source,
         detected_at, is_false_alarm, confidence, ai_results
       )
       VALUES ($1, $2, $3, $4, $5, 'FRIGATE', $6, $7, $8, $9::jsonb)
       RETURNING id`,
      [
        params.cameraId,
        params.zoneId ?? null,
        params.eventType,
        params.status,
        params.priority,
        params.detectedAt,
        params.isFalseAlarm ?? false,
        params.confidence ?? null,
        JSON.stringify(params.aiResults ?? []),
      ],
    );
    return rows[0].id;
  }

  async function resetEventTables(): Promise<void> {
    await pool.query(
      'TRUNCATE notifications, confirmations, event_status_history, event_media, cloud_jobs, events CASCADE',
    );
  }

  it('IT-DB-001 filters events, enforces P0 3h vs non-P0 8h notificationState cutoffs, sorts urgentFirst before pagination, and isolates households/grants', async () => {
    await resetEventTables();
    const now = Date.now();

    // P0 pending (detected 2h ago < 3h cutoff) -> notificationState='pending'
    const p0RecentId = await insertEvent({
      cameraId: cameraA1,
      eventType: 'FIRE_SMOKE_DETECTED',
      status: 'NOTIFIED',
      priority: 'P0',
      detectedAt: new Date(now - 2 * 3600_000),
      confidence: 0.91,
    });
    // P0 expired (detected 4h ago > 3h cutoff) -> notificationState='done'
    const p0ExpiredId = await insertEvent({
      cameraId: cameraA1,
      eventType: 'FIRE_SMOKE_DETECTED',
      status: 'NOTIFIED',
      priority: 'P0',
      detectedAt: new Date(now - 4 * 3600_000),
      confidence: 0.88,
    });
    // P1 pending (detected 5h ago < 8h cutoff) -> notificationState='pending'
    const p1RecentId = await insertEvent({
      cameraId: cameraA1,
      zoneId: zoneA1,
      eventType: 'RESTRICTED_ZONE',
      status: 'ESCALATED',
      priority: 'P1',
      detectedAt: new Date(now - 5 * 3600_000),
      confidence: 0.82,
    });
    // P2 expired (detected 9h ago > 8h cutoff) -> notificationState='done'
    const p2ExpiredId = await insertEvent({
      cameraId: cameraA2,
      eventType: 'UNKNOWN_PERSON',
      status: 'NOTIFIED',
      priority: 'P2',
      detectedAt: new Date(now - 9 * 3600_000),
    });
    // Logged only -> notificationState='logged'
    const p3LoggedId = await insertEvent({
      cameraId: cameraA1,
      eventType: 'PERSON_DETECTED',
      status: 'LOGGED_ONLY',
      priority: 'P3',
      detectedAt: new Date(now - 10 * 60_000),
      isFalseAlarm: true,
    });
    // Household B event (newest timestamp, must never leak to Household A)
    const householdBId = await insertEvent({
      cameraId: cameraB1,
      eventType: 'FALL_DETECTED',
      status: 'NOTIFIED',
      priority: 'P1',
      detectedAt: new Date(now - 1000),
    });

    // 1) Repository direct filters
    const byZoneAndType = await eventsRepository.listEvents({
      page: 1,
      pageSize: 20,
      eventType: ['RESTRICTED_ZONE'],
      status: ['ESCALATED'],
      priority: ['P1'],
      cameraId: cameraA1,
      zoneId: zoneA1,
      isFalseAlarm: false,
      actorId: caregiverA.id,
    });
    expect(byZoneAndType.total).toBe(1);
    expect(byZoneAndType.events[0].id).toBe(p1RecentId);

    // 2) Date range filter (from / to)
    const fromIso = new Date(now - 6 * 3600_000).toISOString();
    const toIso = new Date(now - 1 * 3600_000).toISOString();
    const byDateRange = await expectStatusJson<{
      data: Array<{ id: string }>;
      meta: { total: number };
    }>(
      await request(`/events?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}`, {
        token: caregiverA.token,
      }),
      200,
    );
    expect(byDateRange.meta.total).toBe(3);
    expect(byDateRange.data.map((item) => item.id)).toEqual([p0RecentId, p0ExpiredId, p1RecentId]);

    // 3) notificationState: pending (P0 < 3h + P1 < 8h), done (P0 > 3h + P2 > 8h), logged (LOGGED_ONLY)
    const pendingRes = await expectStatusJson<{ data: Array<{ id: string }> }>(
      await request('/events?notificationState=pending', { token: caregiverA.token }),
      200,
    );
    expect(pendingRes.data.map((item) => item.id)).toEqual([p0RecentId, p1RecentId]);

    const doneRes = await expectStatusJson<{ data: Array<{ id: string }> }>(
      await request('/events?notificationState=done', { token: caregiverA.token }),
      200,
    );
    expect(doneRes.data.map((item) => item.id)).toEqual([p0ExpiredId, p2ExpiredId]);

    const loggedRes = await expectStatusJson<{ data: Array<{ id: string }> }>(
      await request('/events?notificationState=logged&isFalseAlarm=true', {
        token: caregiverA.token,
      }),
      200,
    );
    expect(loggedRes.data.map((item) => item.id)).toEqual([p3LoggedId]);

    // 4) urgentFirst sorts P0 pending -> P1 pending BEFORE pagination even though p3LoggedId is newer
    const urgentPage1 = await expectStatusJson<{
      data: Array<{ id: string }>;
      meta: { total: number };
    }>(
      await request('/events?urgentFirst=true&page=1&pageSize=2', { token: caregiverA.token }),
      200,
    );
    expect(urgentPage1.meta.total).toBe(5);
    expect(urgentPage1.data.map((item) => item.id)).toEqual([p0RecentId, p1RecentId]);

    // 5) Household & grant isolation: viewerA sees only cameraA1 (4 events), viewerAUngranted sees 0, sysAdmin sees all 6
    const viewerList = await expectStatusJson<{
      data: Array<{ id: string }>;
      meta: { total: number };
    }>(await request('/events', { token: viewerA.token }), 200);
    expect(viewerList.meta.total).toBe(4);
    expect(viewerList.data.map((item) => item.id)).not.toContain(p2ExpiredId);
    expect(viewerList.data.map((item) => item.id)).not.toContain(householdBId);

    const ungrantedList = await expectStatusJson<{
      data: Array<{ id: string }>;
      meta: { total: number };
    }>(await request('/events', { token: viewerAUngranted.token }), 200);
    expect(ungrantedList.meta.total).toBe(0);

    const adminList = await expectStatusJson<{
      data: Array<{ id: string }>;
      meta: { total: number };
    }>(await request('/events', { token: sysAdmin.token }), 200);
    expect(adminList.meta.total).toBe(6);
  });

  it('IT-DB-001 returns scoped /events/stats, /events/:id detail + statusHistory, and UNCERTAIN cloud_job notifications', async () => {
    await resetEventTables();
    const now = Date.now();

    const insideWindowId = await insertEvent({
      cameraId: cameraA1,
      zoneId: zoneA1,
      eventType: 'PERSON_DETECTED',
      status: 'NOTIFIED',
      priority: 'P2',
      detectedAt: new Date(now - 30 * 60_000),
      confidence: 0.77,
      aiResults: [
        {
          resultId: randomUUID(),
          observationId: 'obs-1',
          revision: 1,
          module: 'M4_ZONE',
          modelVersion: 'v1',
          processedAt: new Date(now - 29 * 60_000).toISOString(),
          label: 'PERSON_DETECTED',
          status: 'SUCCESS',
          confidence: 0.77,
        },
      ],
    });
    await insertEvent({
      cameraId: cameraA2,
      eventType: 'FALL_DETECTED',
      status: 'RESOLVED',
      priority: 'P1',
      detectedAt: new Date(now - 2 * 3600_000),
      isFalseAlarm: true,
    });
    // Outside 1h window (must be excluded from windowHours=1)
    await insertEvent({
      cameraId: cameraA1,
      eventType: 'UNKNOWN_PERSON',
      status: 'DETECTED',
      priority: 'P2',
      detectedAt: new Date(now - 3 * 3600_000),
    });
    // Household B event
    await insertEvent({
      cameraId: cameraB1,
      eventType: 'FIRE_SMOKE_DETECTED',
      status: 'NOTIFIED',
      priority: 'P0',
      detectedAt: new Date(now - 10 * 60_000),
    });

    const stats1h = await expectStatusJson<{
      windowHours: number;
      totalEvents: number;
      personDetectedCount: number;
      pendingCount: number;
      cameraOnlineCount: number;
      cameraTotalCount: number;
      latestPendingEvent: { id: string } | null;
    }>(await request('/events/stats?windowHours=1', { token: caregiverA.token }), 200);
    expect(stats1h).toMatchObject({
      windowHours: 1,
      totalEvents: 1,
      personDetectedCount: 1,
      pendingCount: 1,
      cameraOnlineCount: 1,
      cameraTotalCount: 2,
      latestPendingEvent: { id: insideWindowId },
    });

    const stats24h = await expectStatusJson<{
      totalEvents: number;
      resolvedCount: number;
      falseAlarmCount: number;
    }>(await request('/events/stats?windowHours=24', { token: caregiverA.token }), 200);
    expect(stats24h).toMatchObject({
      totalEvents: 3,
      resolvedCount: 1,
      falseAlarmCount: 1,
    });

    const adminStats = await expectStatusJson<{
      totalEvents: number;
      cameraOnlineCount: number;
      cameraTotalCount: number;
    }>(await request('/events/stats?windowHours=24', { token: sysAdmin.token }), 200);
    expect(adminStats).toMatchObject({
      totalEvents: 4,
      cameraOnlineCount: 2,
      cameraTotalCount: 3,
    });

    // Seed status history + PENDING sqs notification backed by a FAILED cloud_job -> UNCERTAIN
    await pool.query(
      `INSERT INTO event_status_history(event_id, from_status, to_status, reason, actor_type, actor_user_id, channel)
       VALUES ($1, 'DETECTED', 'NOTIFIED', 'RULE_MATCHED', 'SYSTEM', $2, 'DASHBOARD')`,
      [insideWindowId, caregiverA.id],
    );
    const notifId = randomUUID();
    await pool.query(
      `INSERT INTO notifications(id, event_id, recipient_user_id, channel, status, escalation_level, delivery_driver, payload)
       VALUES ($1, $2, $3, 'SNS_EMAIL', 'PENDING', 0, 'sqs', '{}'::jsonb)`,
      [notifId, insideWindowId, caregiverA.id],
    );
    await pool.query(
      `INSERT INTO cloud_jobs(id, event_id, kind, owner_user_id, status, attempts)
       VALUES ($1, $2, 'notification.job', $3, 'FAILED', 3)`,
      [notifId, insideWindowId, caregiverA.id],
    );

    const detail = await expectStatusJson<{
      id: string;
      zone: { id: string; name: string } | null;
      aiResults: Array<{ module: string; label: string }>;
      statusHistory: Array<{ fromStatus: string; toStatus: string; actorName: string }>;
    }>(await request(`/events/${insideWindowId}`, { token: caregiverA.token }), 200);
    expect(detail.id).toBe(insideWindowId);
    expect(detail.zone).toEqual({ id: zoneA1, name: 'Restricted Stove' });
    expect(detail.aiResults).toHaveLength(1);
    expect(detail.statusHistory[0]).toMatchObject({
      fromStatus: 'DETECTED',
      toStatus: 'NOTIFIED',
      actorName: 'Caregiver A',
    });

    const notifications = await expectStatusJson<{
      data: Array<{ id: string; channel: string; status: string; errorCode: string | null }>;
    }>(await request(`/events/${insideWindowId}/notifications`, { token: caregiverA.token }), 200);
    expect(notifications.data).toEqual([
      expect.objectContaining({
        id: notifId,
        channel: 'SNS_EMAIL',
        status: 'PENDING',
        errorCode: 'UNCERTAIN',
      }),
    ]);

    expect((await request(`/events/${insideWindowId}`, { token: caregiverB.token })).status).toBe(
      403,
    );
    expect((await request(`/events/${randomUUID()}`, { token: caregiverA.token })).status).toBe(
      404,
    );
  });

  it('POST /events/sos creates P1 ESCALATED WELLNESS_TIMEOUT, scopes TELEGRAM notifications to active household ADMIN/CAREGIVER, and streams SSE only to same household', async () => {
    await resetEventTables();

    expect(
      (await request('/events/sos', { method: 'POST', body: { note: 'Unauth' } })).status,
    ).toBe(401);
    expect(
      (
        await request('/events/sos', {
          method: 'POST',
          token: viewerA.token,
          body: { note: 'x'.repeat(501) },
        })
      ).status,
    ).toBe(400);

    const abortA = new AbortController();
    const abortB = new AbortController();
    const streamA = await fetch(`${origin}/events/stream?token=${caregiverA.token}`, {
      signal: AbortSignal.any([abortA.signal, AbortSignal.timeout(8000)]),
    });
    const streamB = await fetch(`${origin}/events/stream?token=${caregiverB.token}`, {
      signal: AbortSignal.any([abortB.signal, AbortSignal.timeout(8000)]),
    });

    try {
      expect(streamA.status).toBe(200);
      expect(streamB.status).toBe(200);
      const readerA = streamA.body!.getReader();
      const readerB = streamB.body!.getReader();

      const sosRes = await request('/events/sos', {
        method: 'POST',
        token: viewerA.token,
        body: { note: '  Can giup do khan cap  ' },
      });
      const sos = await expectStatusJson<{
        id: string;
        eventType: string;
        status: string;
        priority: string;
        wellnessResidentUserId: string;
      }>(sosRes, 201);

      expect(sos).toMatchObject({
        eventType: 'WELLNESS_TIMEOUT',
        status: 'ESCALATED',
        priority: 'P1',
        wellnessResidentUserId: viewerA.id,
      });

      const eventRow = (
        await pool.query<{
          source: string;
          wellness_owner_user_id: string;
          wellness_resident_user_id: string;
          rule_snapshot: Record<string, unknown>;
        }>(
          'SELECT source, wellness_owner_user_id, wellness_resident_user_id, rule_snapshot FROM events WHERE id=$1',
          [sos.id],
        )
      ).rows[0];
      expect(eventRow).toMatchObject({
        source: 'MANUAL',
        wellness_owner_user_id: caregiverA.id,
        wellness_resident_user_id: viewerA.id,
        rule_snapshot: {
          priority: 'P1',
          source: 'MANUAL_SOS',
          requesterUserId: viewerA.id,
          note: 'Can giup do khan cap',
        },
      });

      const historyRows = (
        await pool.query<{
          from_status: string;
          to_status: string;
          reason: string;
          actor_type: string;
          actor_user_id: string;
          channel: string;
        }>(
          'SELECT from_status, to_status, reason, actor_type, actor_user_id, channel FROM event_status_history WHERE event_id=$1',
          [sos.id],
        )
      ).rows;
      expect(historyRows).toEqual([
        {
          from_status: 'NOTIFIED',
          to_status: 'ESCALATED',
          reason: 'VIEWER_SOS_HELP',
          actor_type: 'USER',
          actor_user_id: viewerA.id,
          channel: 'DASHBOARD',
        },
      ]);

      // TELEGRAM PENDING must go ONLY to active ADMIN/CAREGIVER in Household A
      const notifRows = (
        await pool.query<{ recipient_user_id: string; channel: string; status: string }>(
          'SELECT recipient_user_id, channel, status FROM notifications WHERE event_id=$1',
          [sos.id],
        )
      ).rows;
      expect(notifRows.every((row) => row.channel === 'TELEGRAM' && row.status === 'PENDING')).toBe(
        true,
      );
      expect(notifRows.map((row) => row.recipient_user_id).sort()).toEqual(
        [adminA.id, caregiverA.id].sort(),
      );
      expect(notifRows.map((row) => row.recipient_user_id)).not.toContain(inactiveCaregiverA.id);
      expect(notifRows.map((row) => row.recipient_user_id)).not.toContain(viewerAUngranted.id);
      expect(notifRows.map((row) => row.recipient_user_id)).not.toContain(caregiverB.id);

      // Emit a sentinel event for Household B so readerB receives a frame and proves sos.id was never delivered to B.
      const sentinelB = await insertEvent({
        cameraId: cameraB1,
        eventType: 'PERSON_DETECTED',
        status: 'NOTIFIED',
        priority: 'P3',
        detectedAt: new Date(),
      });
      await eventsService.publishCommittedUpdate(sentinelB);

      const readUntilId = async (
        reader: ReadableStreamDefaultReader<Uint8Array>,
        expectedId: string,
      ): Promise<string> => {
        const decoder = new TextDecoder();
        let buffer = '';
        while (!buffer.includes(expectedId)) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
        }
        return buffer;
      };

      const [receivedA, receivedB] = await Promise.all([
        readUntilId(readerA, sos.id),
        readUntilId(readerB, sentinelB),
      ]);
      expect(receivedA).toContain('event: event.created');
      expect(receivedA).toContain(sos.id);
      expect(receivedB).toContain(sentinelB);
      expect(receivedB).not.toContain(sos.id);
    } finally {
      abortA.abort();
      abortB.abort();
    }
  });

  it('POST /events/:id/confirm (IM_OK / NEED_HELP) and POST /events/:id/close enforce state machine, SSE emission, and household RBAC', async () => {
    await resetEventTables();

    const eventOk = await insertEvent({
      cameraId: cameraA1,
      eventType: 'FALL_DETECTED',
      status: 'NOTIFIED',
      priority: 'P1',
      detectedAt: new Date(),
    });
    const eventHelp = await insertEvent({
      cameraId: cameraA1,
      eventType: 'FIRE_SMOKE_DETECTED',
      status: 'NOTIFIED',
      priority: 'P0',
      detectedAt: new Date(),
    });

    const abort = new AbortController();
    const stream = await fetch(`${origin}/events/stream?token=${caregiverA.token}`, {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]),
    });

    try {
      expect(stream.status).toBe(200);
      const reader = stream.body!.getReader();

      // Cross-household confirm must be rejected with 403
      expect(
        (
          await request(`/events/${eventOk}/confirm`, {
            method: 'POST',
            token: caregiverB.token,
            body: { response: 'IM_OK', commandId: randomUUID() },
          })
        ).status,
      ).toBe(403);

      // IM_OK -> RESOLVED
      const confirmOk = await expectStatusJson<{
        resultingStatus: string;
        response: string;
        phase: string;
      }>(
        await request(`/events/${eventOk}/confirm`, {
          method: 'POST',
          token: viewerA.token,
          body: { response: 'IM_OK', note: 'False fall', commandId: randomUUID() },
        }),
        200,
      );
      expect(confirmOk).toMatchObject({
        resultingStatus: 'RESOLVED',
        response: 'IM_OK',
        phase: 'INITIAL',
      });

      // Confirming an already RESOLVED event with a new commandId -> 409 Conflict
      expect(
        (
          await request(`/events/${eventOk}/confirm`, {
            method: 'POST',
            token: caregiverA.token,
            body: { response: 'IM_OK', commandId: randomUUID() },
          })
        ).status,
      ).toBe(409);

      // NEED_HELP -> ESCALATED, then close -> CLOSED
      const confirmHelp = await expectStatusJson<{ resultingStatus: string; phase: string }>(
        await request(`/events/${eventHelp}/confirm`, {
          method: 'POST',
          token: caregiverA.token,
          body: { response: 'NEED_HELP', commandId: randomUUID() },
        }),
        200,
      );
      expect(confirmHelp).toMatchObject({ resultingStatus: 'ESCALATED', phase: 'INITIAL' });

      expect(
        (
          await request(`/events/${eventHelp}/close`, {
            method: 'POST',
            token: caregiverB.token,
            body: { note: 'Unauthorized close', commandId: randomUUID() },
          })
        ).status,
      ).toBe(403);

      const closeRes = await expectStatusJson<{
        resultingStatus: string;
        response: string;
        phase: string;
      }>(
        await request(`/events/${eventHelp}/close`, {
          method: 'POST',
          token: caregiverA.token,
          body: { note: 'Handled on site', commandId: randomUUID() },
        }),
        200,
      );
      expect(closeRes).toMatchObject({
        resultingStatus: 'CLOSED',
        response: 'ACKNOWLEDGED',
        phase: 'EMERGENCY',
      });

      // Closing an already CLOSED event with a new commandId -> 409
      expect(
        (
          await request(`/events/${eventHelp}/close`, {
            method: 'POST',
            token: caregiverA.token,
            body: { commandId: randomUUID() },
          })
        ).status,
      ).toBe(409);

      const decoder = new TextDecoder();
      let sseBuffer = '';
      while (!sseBuffer.includes(eventOk) || !sseBuffer.includes('"CLOSED"')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        sseBuffer += decoder.decode(chunk.value, { stream: true });
      }
      expect(sseBuffer).toContain('event: event.updated');
      expect(sseBuffer).toContain(eventOk);
      expect(sseBuffer).toContain(eventHelp);
    } finally {
      abort.abort();
    }
  });
});
