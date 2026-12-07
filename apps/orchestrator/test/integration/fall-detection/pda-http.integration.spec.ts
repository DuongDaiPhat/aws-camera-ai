import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { hash } from 'argon2';
import cookieParser from 'cookie-parser';
import { Pool } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import YAML from 'yaml';
import { AuthModule } from '../../../src/auth/auth.module';
import type { UserRole } from '../../../src/auth/auth.types';
import { CognitoVerifierService } from '../../../src/auth/cognito-verifier.service';
import { MediaMtxService } from '../../../src/camera-sources/media-mtx.service';
import { DatabaseModule, PG_POOL } from '../../../src/database/database.module';
import { EventsModule } from '../../../src/events/events.module';
import { EventsRepository } from '../../../src/events/events.repository';
import { EventsService } from '../../../src/events/events.service';
import type { EventSummaryDto } from '../../../src/events/dto/event-summary-response.dto';
import { HouseholdModule } from '../../../src/household/household.module';
import { NotificationCloudModule } from '../../../src/notification-cloud/notification-cloud.module';
import { EmailNotificationSettingsService } from '../../../src/notification-cloud/email-notification-settings.service';
import { NotificationRegistrationProvider } from '../../../src/notification-cloud/notification-registration.provider';
import { PlaybackModule } from '../../../src/playback/playback.module';
import { RECORDING_ARCHIVE } from '../../../src/playback/playback.types';
import { ZonesModule } from '../../../src/zones/zones.module';

const password = 'Pda-local-qa-password';
const slugA = 'pda_camera_a';
const slugB = 'pda_camera_b';
const phonePath = '/account/alert-delivery/phone';
const emailPath = '/account/alert-delivery/email';
const aiPath = '/household/ai-modules';
const validFlags = { m1Face: true, m2aFall: true, m3Fire: true, m4Zone: true, m5Wellness: true };
const phoneFlags = { smsEnabled: false, callEnabled: false };
const polygon = [
  [0, 0],
  [1, 0],
  [0, 1],
];

interface Actor {
  id: string;
  email: string;
  token: string;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  token?: string;
  cookie?: string;
  body?: object;
}

async function expectJson<T>(response: Response, status: number): Promise<T> {
  expect(response.status).toBe(status);
  return (await response.json()) as T;
}

describe('PDA HTTP integration with migrated PostgreSQL', () => {
  jest.setTimeout(120_000);

  let app: INestApplication | undefined;
  let postgres: StartedTestContainer | undefined;
  let frigate: Server;
  let frigateReady = true;
  let frigateRaw = 'cameras: {}\n';
  let frigateStartedAt = 1_000;
  let videoDirectory: string | undefined;
  let pool: Pool;
  let databaseUrl: string;
  let origin: string;
  let passwordHash: string;
  let admin: Actor;
  let owner: Actor;
  let other: Actor;
  let viewer: Actor;
  let lockedActor: Actor;
  let cameraA: string;
  let cameraB: string;
  let eventA: string;
  let eventB: string;
  let zoneA: string;
  const register = jest.fn().mockResolvedValue(undefined);
  const confirmed = jest.fn().mockResolvedValue(false);
  const clipBytes = Buffer.from('PDA recording adapter fixture');
  const recordList = jest.fn((_slug: string, start: number, end: number) =>
    Promise.resolve([{ start, end }]),
  );

  beforeAll(async () => {
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'pda_integration',
        POSTGRES_PASSWORD: 'isolated-fixture',
        POSTGRES_USER: 'postgres',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();
    const example = parseEnv(
      await readFile(resolve(__dirname, '../../../../../.env.example'), 'utf8'),
    );
    frigate = createServer(async (request, response) => {
      if (!frigateReady) {
        response.writeHead(503).end();
        return;
      }
      if (request.method === 'POST' && request.url?.startsWith('/api/config/save')) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        frigateRaw = Buffer.concat(chunks).toString('utf8');
        frigateStartedAt += 10;
        response.writeHead(200).end();
        return;
      }
      if (request.url === '/api/config/raw') {
        response.writeHead(200).end(frigateRaw);
        return;
      }
      const responseBody =
        request.url === '/api/config'
          ? YAML.parse(frigateRaw)
          : { service: { uptime: 1, last_updated: frigateStartedAt + 1 }, cameras: {} };
      response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify(responseBody));
    });
    await new Promise<void>((ready) => frigate.listen(0, '127.0.0.1', ready));
    videoDirectory = await mkdtemp(join(tmpdir(), 'pda-http-video-'));
    databaseUrl = `postgresql://postgres:isolated-fixture@${postgres.getHost()}:${postgres.getMappedPort(5432)}/pda_integration`;
    const settings = {
      ...example,
      DATABASE_URL: databaseUrl,
      AUTH_PROVIDER: 'jwt',
      JWT_SECRET: randomUUID(),
      JWT_ACCESS_TTL: '3600',
      JWT_REFRESH_TTL: '7200',
      FRIGATE_URL: `http://127.0.0.1:${(frigate.address() as AddressInfo).port}`,
      FRIGATE_SYNC_TIMEOUT_MS: '500',
      CAMERA_VIDEO_STORAGE_PATH: videoDirectory,
      MINIO_ENDPOINT: 'http://127.0.0.1:1',
      MINIO_ROOT_PASSWORD: 'isolated-fixture',
      INTERNAL_SERVICE_TOKEN: randomUUID(),
      TELEGRAM_ENABLED: 'false',
      SENDER_DRY_RUN: 'true',
      APP_ENV: 'dev',
      AWS_REGION: 'ap-southeast-1',
      NOTIFICATION_DRIVER: 'sqs',
      SNS_EMAIL_TOPIC_PREFIX_ARN:
        'arn:aws:sns:ap-southeast-1:000000000000:argusai-dev-incident-email-user-',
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
        EventsModule,
        HouseholdModule,
        NotificationCloudModule,
        PlaybackModule,
        ZonesModule,
      ],
    })
      .overrideProvider(NotificationRegistrationProvider)
      .useValue({ register, confirmed })
      .overrideProvider(RECORDING_ARCHIVE)
      .useValue({ list: recordList, clip: async () => clipBytes })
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
    passwordHash = await hash(password);
    admin = await seedActor('admin@camerai.local', 'ADMIN');
    owner = await seedActor('owner-a@example.test', 'CAREGIVER');
    other = await seedActor('owner-b@example.test', 'CAREGIVER');
    viewer = await seedActor('viewer-a@example.test', 'VIEWER', owner.id);
    lockedActor = await seedActor('lock-test@example.test', 'VIEWER', owner.id);
    cameraA = await seedCamera(owner.id, slugA);
    cameraB = await seedCamera(other.id, slugB);
    await pool.query(
      'INSERT INTO camera_access_grants(user_id,camera_id,can_live,can_playback) VALUES ($1,$2,true,true)',
      [viewer.id, cameraA],
    );
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO zones(camera_id,name,slug,zone_type,polygon)
       VALUES ($1,'QA area','qa_area','RESTRICTED',$2) RETURNING id`,
      [cameraA, JSON.stringify(polygon)],
    );
    zoneA = rows[0].id;
    await pool.query(
      `INSERT INTO events(camera_id,event_type,detected_at)
       SELECT $1, 'PERSON_DETECTED', '2026-01-01 00:00:00+00'::timestamptz + n * interval '1 minute'
       FROM generate_series(1,101) AS n`,
      [cameraA],
    );
    const visible = await pool.query<{ id: string }>(
      'SELECT id FROM events WHERE camera_id=$1 ORDER BY detected_at DESC LIMIT 1',
      [cameraA],
    );
    eventA = visible.rows[0].id;
    const hidden = await pool.query<{ id: string }>(
      'INSERT INTO events(camera_id,event_type,detected_at) VALUES ($1,$2,now()) RETURNING id',
      [cameraB, 'UNKNOWN_PERSON'],
    );
    eventB = hidden.rows[0].id;
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (frigate) await new Promise<void>((done) => frigate.close(() => done()));
      } finally {
        try {
          await postgres?.stop();
        } finally {
          if (videoDirectory) await rm(videoDirectory, { recursive: true, force: true });
        }
      }
    }
  });

  function request(path: string, options: RequestOptions = {}): Promise<Response> {
    const { token, cookie, body, method = 'GET' } = options;
    const multipart = body instanceof FormData;
    return fetch(origin + path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}),
      },
      body: multipart ? body : body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  }

  async function login(email: string) {
    const response = await request('/auth/login', { method: 'POST', body: { email, password } });
    const tokens = await expectJson<{ accessToken: string; refreshToken: string }>(response, 200);
    const setCookie = response.headers.get('set-cookie');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Path=/api/v1/auth');
    return { ...tokens, cookie: setCookie!.split(';')[0] };
  }

  async function seedActor(email: string, role: UserRole, household?: string): Promise<Actor> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users(email, password_hash, full_name, role, household_owner_id)
       VALUES ($1,$2,'PDA test',$3,$4) RETURNING id`,
      [email, passwordHash, role, household ?? null],
    );
    return { id: rows[0].id, email, token: (await login(email)).accessToken };
  }

  async function seedCamera(actor: string, slug: string) {
    const { rows: devices } = await pool.query<{ id: string }>(
      `INSERT INTO devices(owner_user_id,name,device_type,status)
       VALUES ($1,$2,'EDGE_GATEWAY','ONLINE') RETURNING id`,
      [actor, slug],
    );
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO cameras(device_id,name,slug,rtsp_url) VALUES ($1,$2,$2,$3) RETURNING id',
      [devices[0].id, slug, `rtsp://127.0.0.1:8554/${slug}`],
    );
    await pool.query(
      "INSERT INTO camera_sources(camera_id,source_type,rtsp_url) VALUES ($1,'RTSP',$2)",
      [rows[0].id, `rtsp://127.0.0.1:8554/${slug}`],
    );
    return rows[0].id;
  }

  it('PDA-JWT-001 PDA-JWT-002 normalizes email and reads the real JWT session', async () => {
    const session = await login(viewer.email.toUpperCase());
    const me = await expectJson(await request('/auth/me', { token: session.accessToken }), 200);
    expect(me).toMatchObject({ id: viewer.id, role: 'VIEWER', email: viewer.email });
    expect(me).not.toHaveProperty('passwordHash');
  });

  it('PDA-JWT-007 PDA-JWT-007-02 PDA-JWT-007-03 returns the same rejection for wrong password, unknown and inactive accounts', async () => {
    const inactive = await seedActor('inactive@example.test', 'VIEWER', owner.id);
    await pool.query('UPDATE users SET is_active=false WHERE id=$1', [inactive.id]);
    const attempts = [
      { email: viewer.email, password: 'different-valid-length-password' },
      { email: 'not-provisioned@example.test', password },
      { email: inactive.email, password },
    ];
    const rejected = await Promise.all(
      attempts.map(async (body) => {
        const response = await request('/auth/login', { method: 'POST', body });
        expect(response.headers.get('set-cookie')).toBeNull();
        return expectJson(response, 401);
      }),
    );
    expect(rejected[1]).toEqual(rejected[0]);
    expect(rejected[2]).toEqual(rejected[0]);
  });

  it('PDA-JWT-009 PDA-JWT-010 locks the account and resets an expired lock', async () => {
    const path = '/auth/login';
    const body = { email: lockedActor.email, password };
    for (let attempt = 0; attempt < 5; attempt++) {
      const reply = await request(path, {
        method: 'POST',
        body: { ...body, password: 'invalid-password' },
      });
      expect(reply.status).toBe(401);
    }
    expect((await request(path, { method: 'POST', body })).status).toBe(423);
    await pool.query("UPDATE users SET locked_until = now() - interval '1 second' WHERE id=$1", [
      lockedActor.id,
    ]);
    await login(lockedActor.email);
    const { rows } = await pool.query(
      'SELECT failed_login_count,locked_until FROM users WHERE id=$1',
      [lockedActor.id],
    );
    expect(rows[0]).toMatchObject({ failed_login_count: 0, locked_until: null });
  });

  it('PDA-JWT-012 PDA-JWT-013 permits only one concurrent cookie rotation', async () => {
    const session = await login(viewer.email);
    const rotate = () =>
      request('/auth/refresh', { method: 'POST', cookie: session.cookie, body: {} });
    const replies = await Promise.all([rotate(), rotate()]);
    expect(replies.map((response) => response.status).sort()).toEqual([200, 401]);
    const winner = replies.find((response) => response.ok)!;
    const nextCookie = winner.headers.get('set-cookie')!.split(';')[0];
    expect(nextCookie).not.toBe(session.cookie);
    expect((await rotate()).status).toBe(401);
    expect(
      (await request('/auth/refresh', { method: 'POST', cookie: nextCookie, body: {} })).status,
    ).toBe(200);
  });

  it('PDA-JWT-011 PDA-JWT-011-03 PDA-JWT-014-03 rejects unauthenticated access and refresh after logout', async () => {
    const session = await login(viewer.email);
    expect((await request('/auth/me')).status).toBe(401);
    expect((await request('/auth/me', { token: session.refreshToken })).status).toBe(401);
    const logout = await request('/auth/logout', {
      method: 'POST',
      cookie: session.cookie,
      token: session.accessToken,
    });
    expect(logout.status).toBe(204);
    expect(logout.headers.get('set-cookie')).toMatch(/camerai_refresh=;/);
    expect(
      (await request('/auth/refresh', { method: 'POST', cookie: session.cookie, body: {} })).status,
    ).toBe(401);
  });

  it('PDA-EVT-001 PDA-EVT-002 PDA-EVT-002-02 PDA-EVT-004 PDA-EVT-004-02 pages the visible dataset only', async () => {
    type Page = {
      data: Array<{ id: string; cameraId: string }>;
      meta: { total: number; page: number; pageSize: number };
    };
    const page = async (query = '') =>
      expectJson<Page>(await request('/events' + query, { token: viewer.token }), 200);
    const first = await page();
    expect(first.meta).toMatchObject({ total: 101, page: 1, pageSize: 20 });
    expect(first.data).toHaveLength(20);
    expect(first.data[0].id).toBe(eventA);
    expect((await page('?pageSize=1')).data).toHaveLength(1);
    const hundred = await page('?pageSize=100');
    const last = await page('?page=2&pageSize=100');
    expect(hundred.data).toHaveLength(100);
    expect(last.meta.total).toBe(101);
    expect(last.data).toHaveLength(1);
    expect(new Set([...hundred.data, ...last.data].map(({ id }) => id)).size).toBe(101);
    expect((await page('?page=3&pageSize=100')).data).toEqual([]);
    expect((await page(`?cameraId=${cameraB}`)).data).toEqual([]);
  });

  it('PDA-EVT-008 PDA-EVT-009 PDA-EVT-012 streams authorized source events while dropping cross-household events', async () => {
    type StreamEvent = EventSummaryDto;
    const ownEvent = await expectJson<StreamEvent>(
      await request(`/events/${eventA}`, { token: viewer.token }),
      200,
    );
    const blockedEvent = await expectJson<StreamEvent>(
      await request(`/events/${eventB}`, { token: other.token }),
      200,
    );
    const abort = new AbortController();
    const response = await fetch(`${origin}/events/stream?token=${viewer.token}`, {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
    });
    try {
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/event-stream');
      const reader = response.body!.getReader();
      const service = app!.get(EventsService);
      service.emitEvent(blockedEvent, 'event.created', [viewer.id]);
      service.emitEvent(ownEvent, 'event.created', [owner.id]);
      service.emitEvent(ownEvent, 'event.updated', [owner.id]);
      const decoder = new TextDecoder();
      let received = '';
      while (!received.includes('event: event.updated') || received.split(eventA).length < 3) {
        const next = await reader.read();
        if (next.done) break;
        received += decoder.decode(next.value, { stream: true });
      }
      expect(received).toContain('event: event.created');
      expect(received).toContain('event: event.updated');
      expect(received).toContain(eventA);
      expect(received).not.toContain(eventB);
    } finally {
      abort.abort();
    }
  });

  it('PDA-RBAC-002 PDA-RBAC-003 PDA-RBAC-005 PDA-RBAC-006 isolates cameras, events and media', async () => {
    const list = await expectJson<{ data: Array<{ id: string }> }>(
      await request('/cameras', { token: viewer.token }),
      200,
    );
    expect(list.data.map(({ id }) => id)).toEqual([cameraA]);
    expect((await request(`/cameras/${cameraA}`, { token: viewer.token })).status).toBe(200);
    for (const path of [
      `/cameras/${cameraB}`,
      `/cameras/${cameraB}/zones`,
      `/cameras/${cameraB}/snapshot`,
      `/events/${eventB}`,
      `/events/${eventB}/notifications`,
    ]) {
      expect((await request(path, { token: viewer.token })).status).toBe(403);
    }
  });

  it('PDA-RBAC-004 PDA-RBAC-004-02 rejects viewer writes and publishing', async () => {
    const token = viewer.token;
    expect(
      (
        await request(`/cameras/${cameraA}/source`, {
          token,
          method: 'PUT',
          body: { sourceType: 'BROWSER_WEBCAM' },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(`/cameras/${cameraA}/source/browser-session`, {
          token,
          method: 'POST',
          body: {},
        })
      ).status,
    ).toBe(403);
  });

  it.each([
    ['PDA-RBAC-001', 'viewer', 'GET'],
    ['PDA-RBAC-001-02', 'viewer', 'POST'],
    ['PDA-RBAC-001-03', 'viewer', 'PATCH'],
    ['PDA-RBAC-001-04', 'caregiver', 'GET'],
    ['PDA-RBAC-001-05', 'caregiver', 'POST'],
    ['PDA-RBAC-001-06', 'caregiver', 'PATCH'],
  ] as const)('%s rejects access to the admin user endpoint', async (_id, role, method) => {
    const token = role === 'viewer' ? viewer.token : owner.token;
    const target = method === 'PATCH' ? `/users/${viewer.id}/role` : '/users';
    const user = {
      email: 'candidate@example.test',
      fullName: 'QA',
      role: 'VIEWER',
      cognitoSub: 'candidate-qa',
    };
    const body = method === 'PATCH' ? { role: 'CAREGIVER' } : method === 'POST' ? user : undefined;
    expect((await request(target, { method, token, body })).status).toBe(403);
    const { rows } = await pool.query('SELECT role FROM users WHERE id=$1', [viewer.id]);
    expect(rows).toEqual([{ role: 'VIEWER' }]);
  });

  it('PDA-RBAC-006-03 PDA-RBAC-006-04 serves a permitted recording fixture and denies the other household before contacting the archive', async () => {
    const interval = '?startAt=2026-01-01T00%3A00%3A00Z&endAt=2026-01-01T00%3A00%3A03Z';
    const clip = (id: string) =>
      request(`/playback/cameras/${id}/clip${interval}`, { token: viewer.token });
    const allowed = await clip(cameraA);
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get('content-type')).toContain('video/mp4');
    expect(Buffer.from(await allowed.arrayBuffer())).toEqual(clipBytes);
    expect(recordList).toHaveBeenLastCalledWith(slugA, expect.any(Number), expect.any(Number));
    const calls = recordList.mock.calls.length;
    expect((await clip(cameraB)).status).toBe(404);
    expect(recordList).toHaveBeenCalledTimes(calls);
  });

  it('PDA-CAM-012 keeps the exact polygon after changing the source through HTTP', async () => {
    const updated = await expectJson(
      await request(`/cameras/${cameraA}/source`, {
        token: owner.token,
        method: 'PUT',
        body: { sourceType: 'BROWSER_WEBCAM', webcamDeviceLabel: 'QA device' },
      }),
      200,
    );
    expect(updated).toMatchObject({ sourceType: 'BROWSER_WEBCAM' });
    const source = await expectJson(
      await request(`/cameras/${cameraA}/source`, { token: owner.token }),
      200,
    );
    expect(source).toMatchObject({ sourceType: 'BROWSER_WEBCAM' });
    const { rows } = await pool.query('SELECT id,polygon FROM zones WHERE camera_id=$1', [cameraA]);
    expect(rows).toEqual([{ id: zoneA, polygon }]);
    expect(YAML.parse(frigateRaw)).toMatchObject({
      cameras: { [slugA]: { zones: { qa_area: expect.any(Object) } } },
    });
  });

  it('PDA-CAM-012-02 PDA-CAM-013 retries a failed Frigate sync and retains the stored zone', async () => {
    const path = `/cameras/${cameraA}/frigate-sync/retry`;
    const retry = () => request(path, { method: 'POST', token: owner.token });
    frigateReady = false;
    try {
      const failed = await retry();
      expect(failed.ok).toBe(true);
      expect(await failed.json()).toMatchObject({ syncStatus: 'FAILED' });
    } finally {
      frigateReady = true;
    }
    const recovered = await retry();
    expect(recovered.ok).toBe(true);
    expect(await recovered.json()).toMatchObject({ syncStatus: 'SYNCED' });
    const { rows } = await pool.query('SELECT id, polygon FROM zones WHERE camera_id=$1', [
      cameraA,
    ]);
    expect(rows).toEqual([{ id: zoneA, polygon }]);
  });

  it('PDA-CAM-003 creates a camera in the owner household and reads it back', async () => {
    const name = 'Disposable camera';
    const created = await expectJson<{ id: string; name: string }>(
      await request('/household/cameras', { method: 'POST', token: owner.token, body: { name } }),
      201,
    );
    expect(created.name).toBe(name);
    expect(
      await expectJson(await request(`/cameras/${created.id}`, { token: owner.token }), 200),
    ).toMatchObject({ id: created.id, name });
    expect((await request(`/cameras/${created.id}`, { token: other.token })).status).toBe(403);
  });

  it('PDA-CAM-014 PDA-CAM-015 PDA-CAM-016 PDA-CAM-018 preserves uploaded source data and removes the isolated file', async () => {
    const clipCamera = await seedCamera(owner.id, 'pda_upload');
    await pool.query('UPDATE cameras SET is_enabled=false WHERE id=$1', [clipCamera]);
    const path = `/cameras/${clipCamera}/source/video`;
    const send = (body: FormData) => request(path, { method: 'POST', token: owner.token, body });
    const upload = (loop: string) => {
      const form = new FormData();
      form.set(
        'file',
        new Blob(['pda video storage fixture'], { type: 'video/mp4' }),
        'fixture.mp4',
      );
      form.set('loop', loop);
      return send(form);
    };
    const first = await upload('true');
    expect(first.ok).toBe(true);
    expect(await first.json()).toMatchObject({ sourceType: 'VIDEO_FILE', videoLoop: true });
    const [previous] = await readdir(videoDirectory!);
    const second = await upload('false');
    expect(second.ok).toBe(true);
    expect(await second.json()).toMatchObject({ sourceType: 'VIDEO_FILE', videoLoop: false });
    const [stored] = await readdir(videoDirectory!);
    expect(stored).not.toBe(previous);
    expect(await readFile(join(videoDirectory!, stored), 'utf8')).toBe('pda video storage fixture');
    const fileInputs = [new FormData(), new FormData()];
    fileInputs[0].set('loop', 'true');
    fileInputs[1].set('file', new Blob(['text'], { type: 'text/plain' }), 'text.txt');
    for (const input of fileInputs) expect((await send(input)).status).toBe(400);
    expect(await readdir(videoDirectory!)).toEqual([stored]);
    expect((await request(path, { method: 'DELETE', token: owner.token })).status).toBe(204);
    expect(await readdir(videoDirectory!)).toEqual([]);
  });

  it.failing('PDA-CAM-016-02 rejects an empty MP4 (known gap: currently returns 201)', async () => {
    const cameraId = await seedCamera(owner.id, 'pda_empty_upload');
    await pool.query('UPDATE cameras SET is_enabled=false WHERE id=$1', [cameraId]);
    const body = new FormData();
    body.set('file', new Blob([], { type: 'video/mp4' }), 'empty.mp4');
    const response = await request(`/cameras/${cameraId}/source/video`, {
      method: 'POST',
      token: owner.token,
      body,
    });
    expect(response.status).toBe(400);
  });

  it('PDA-LIVE-004 PDA-RBAC-007 rechecks live grant for an already issued read session', async () => {
    const session = app!.get(MediaMtxService).createBrowserReadSession(slugA, cameraA, viewer.id);
    const token = new URL(session.streamUrl).searchParams.get('token');
    expect(token).toBeTruthy();
    const authorize = () =>
      request('/mediamtx/authorize', {
        method: 'POST',
        body: { action: 'read', protocol: 'webrtc', path: slugA, token },
      });
    expect((await authorize()).status).toBe(204);
    try {
      const revoked = await request(`/household/members/${viewer.id}/cameras`, {
        method: 'PUT',
        token: owner.token,
        body: { grants: [] },
      });
      expect(revoked.status).toBe(200);
      expect((await authorize()).status).toBe(401);
      expect((await request(`/cameras/${cameraA}`, { token: viewer.token })).status).toBe(403);
      expect((await request(`/events/${eventA}`, { token: viewer.token })).status).toBe(403);
    } finally {
      await pool.query(
        `INSERT INTO camera_access_grants(user_id,camera_id,can_live,can_playback) VALUES ($1,$2,true,true)
         ON CONFLICT (user_id,camera_id) DO UPDATE SET can_live=true,can_playback=true`,
        [viewer.id, cameraA],
      );
    }
  });

  it('PDA-PHONE-001 PDA-PHONE-005 PDA-PHONE-007 synchronizes the contact both ways', async () => {
    const token = owner.token;
    const phone = await expectJson(
      await request(phonePath, {
        method: 'PUT',
        token,
        body: { ...phoneFlags, phone: '090 123 4567' },
      }),
      200,
    );
    expect(phone).toMatchObject({
      phone: '+84901234567',
      accountPhone: '+84901234567',
      smsAvailable: false,
      callAvailable: false,
    });
    expect(await expectJson(await request('/account', { token }), 200)).toMatchObject({
      phone: '+84901234567',
    });
    expect(
      (
        await request('/account/profile', {
          method: 'PATCH',
          token,
          body: { fullName: 'QA owner', phone: '0912345678' },
        })
      ).status,
    ).toBe(200);
    expect(
      await expectJson(await request(phonePath, { method: 'PUT', token, body: phoneFlags }), 200),
    ).toMatchObject({ phone: '+84912345678', accountPhone: '+84912345678' });
  });

  it.each([
    ['PDA-PHONE-006', null],
    ['PDA-PHONE-006-02', '   '],
  ])('%s removes the number from both persisted views', async (_id, phone) => {
    const token = owner.token;
    expect(
      (
        await request(phonePath, {
          method: 'PUT',
          token,
          body: { ...phoneFlags, phone: '0912345678' },
        })
      ).status,
    ).toBe(200);
    expect(
      await expectJson(
        await request(phonePath, {
          method: 'PUT',
          token,
          body: { ...phoneFlags, phone },
        }),
        200,
      ),
    ).toMatchObject({ phone: null, accountPhone: null, status: 'OFF' });
    expect(await expectJson(await request('/account', { token }), 200)).toMatchObject({
      phone: null,
    });
    expect(await expectJson(await request(phonePath, { token: other.token }), 200)).toMatchObject({
      phone: null,
    });
  });

  it('PDA-EMAIL-001 PDA-EMAIL-005 PDA-EMAIL-011 persists pending registration privately without duplicate SNS requests', async () => {
    const callsBefore = register.mock.calls.length;
    const body = { enabled: true, email: 'PDA-Notify@Example.Test' };
    const update = () => request(emailPath, { method: 'PUT', token: owner.token, body });
    expect(await expectJson(await update(), 200)).toMatchObject({
      email: 'pda-notify@example.test',
      status: 'PENDING',
      confirmationSent: true,
    });
    expect((await update()).status).toBe(200);
    expect(register).toHaveBeenCalledTimes(callsBefore + 1);
    const response = await request(emailPath, { token: other.token });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await expectJson(response, 200)).toMatchObject({ email: other.email, status: 'OFF' });
  });

  it('PDA-EMAIL-004 PDA-EMAIL-007 promotes an address only after the configured provider confirms it', async () => {
    const token = other.token;
    const update = (email: string) =>
      request(emailPath, { method: 'PUT', token, body: { enabled: true, email } });
    const first = 'pda-first@example.test';
    const next = 'pda-next@example.test';
    expect(await expectJson(await update(first), 200)).toMatchObject({
      email: first,
      status: 'PENDING',
    });
    const settings = app!.get(EmailNotificationSettingsService);
    confirmed.mockImplementation(async (_topic, email: string) => email === first);
    try {
      await settings.verifyPending();
      expect(await expectJson(await request(emailPath, { token }), 200)).toMatchObject({
        email: first,
        status: 'VERIFIED',
      });
      expect((await update(next)).status).toBe(429);
      await pool.query(
        "UPDATE user_email_alert_settings SET requested_at = clock_timestamp() - interval '61 seconds' WHERE user_id=$1",
        [other.id],
      );
      expect(await expectJson(await update(next), 200)).toMatchObject({
        email: first,
        pendingEmail: next,
        status: 'VERIFIED',
      });
      confirmed.mockImplementation(async (_topic, email: string) => email === next);
      await settings.verifyPending();
      expect(await expectJson(await request(emailPath, { token }), 200)).toMatchObject({
        email: next,
        pendingEmail: null,
        status: 'VERIFIED',
      });
    } finally {
      confirmed.mockReset().mockResolvedValue(false);
    }
  });

  it.each([
    ['PDA-EMAIL-006', -1, 0],
    ['PDA-EMAIL-006-02', 0, 1],
  ])('%s checks the three-day resend boundary', async (_id, delta, registrations) => {
    const actor = await seedActor(`resend-${randomUUID()}@example.test`, 'CAREGIVER');
    const body = { enabled: true, email: actor.email };
    const update = () => request(emailPath, { method: 'PUT', token: actor.token, body });
    expect((await update()).status).toBe(200);
    const requestedAt = new Date(Date.now() - 3 * 86_400_000);
    await pool.query('UPDATE user_email_alert_settings SET requested_at=$2 WHERE user_id=$1', [
      actor.id,
      requestedAt,
    ]);
    const before = register.mock.calls.length;
    const now = jest
      .spyOn(Date, 'now')
      .mockReturnValue(requestedAt.getTime() + 3 * 86_400_000 + delta);
    try {
      expect((await update()).status).toBe(200);
      expect(register).toHaveBeenCalledTimes(before + registrations);
    } finally {
      now.mockRestore();
    }
  });

  it('PDA-AI-001 PDA-AI-002 PDA-AI-005 PDA-AI-014 persists the household flags with a scoped audit entry', async () => {
    expect(await expectJson(await request(aiPath, { token: owner.token }), 200)).toMatchObject(
      validFlags,
    );
    const flags = { ...validFlags, m1Face: false, m3Fire: false };
    const reply = await request(aiPath, { method: 'PUT', token: owner.token, body: flags });
    expect(reply.headers.get('Cache-Control')).toBe('no-store');
    expect(await expectJson(reply, 200)).toMatchObject(flags);
    expect(await expectJson(await request(aiPath, { token: owner.token }), 200)).toMatchObject(
      flags,
    );
    expect(await expectJson(await request(aiPath, { token: other.token }), 200)).toMatchObject(
      validFlags,
    );
    expect((await request(`/events/${eventA}`, { token: owner.token })).status).toBe(200);
    const { rows } = await pool.query(
      `SELECT actor_user_id FROM audit_logs WHERE actor_user_id=$1 AND action='HOUSEHOLD_AI_MODULES_UPDATED'`,
      [owner.id],
    );
    expect(rows).toEqual([{ actor_user_id: owner.id }]);
  });

  it('PDA-AI-004 through PDA-AI-004-06 enforces the read and write role matrix', async () => {
    for (const [token, status] of [
      [undefined, 401],
      [admin.token, 403],
      [viewer.token, 403],
    ] as const) {
      expect((await request(aiPath, { token })).status).toBe(status);
      expect((await request(aiPath, { token, method: 'PUT', body: validFlags })).status).toBe(
        status,
      );
    }
  });

  it('PDA-AI-002-02 PDA-AI-002-03 PDA-AI-006-02 PDA-AI-009 exposes committed module flags to camera event processing', async () => {
    const events = app!.get(EventsRepository);
    const flags = {
      m1Face: false,
      m2aFall: false,
      m3Fire: false,
      m4Zone: false,
      m5Wellness: false,
    };
    const update = (body: typeof flags) =>
      request(aiPath, { method: 'PUT', token: owner.token, body });
    expect(await expectJson(await update(flags), 200)).toMatchObject(flags);
    expect(await events.findCameraBySlug(slugA)).toMatchObject({
      ai_m1_face_enabled: false,
      ai_m4_zone_enabled: false,
    });
    expect(await events.findCameraBySlug(slugB)).toMatchObject({
      ai_m1_face_enabled: true,
      ai_m4_zone_enabled: true,
    });
    expect(await expectJson(await update(validFlags), 200)).toMatchObject(validFlags);
    expect(await events.findCameraBySlug(slugA)).toMatchObject({
      ai_m1_face_enabled: true,
      ai_m4_zone_enabled: true,
    });
  });

  it('PDA-COG-011 PDA-COG-011-02 rejects Cognito-only administration in the JWT provider', async () => {
    expect(
      (
        await request('/users', {
          method: 'POST',
          token: admin.token,
          body: {
            email: 'new@example.test',
            role: 'VIEWER',
            fullName: 'QA person',
            cognitoSub: 'fixture-sub',
          },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(`/users/${viewer.id}/role`, {
          method: 'PATCH',
          token: admin.token,
          body: { role: 'CAREGIVER' },
        })
      ).status,
    ).toBe(409);
  });

  it('PDA-COG-004 PDA-COG-005 PDA-COG-006 PDA-COG-006-02 PDA-COG-009 PDA-COG-010 PDA-COG-010-02 maps verified claims, persists user changes and audits the actor', async () => {
    const userPoolId = 'ap-southeast-1_PdaTest';
    const issuer = `https://cognito-idp.ap-southeast-1.amazonaws.com/${userPoolId}`;
    const adminSub = randomUUID();
    const memberSub = randomUUID();
    await pool.query('UPDATE users SET cognito_issuer=$2,cognito_sub=$3 WHERE id=$1', [
      admin.id,
      issuer,
      adminSub,
    ]);
    const settings = {
      DATABASE_URL: databaseUrl,
      AUTH_PROVIDER: 'cognito',
      COGNITO_USER_POOL_ID: userPoolId,
      COGNITO_CLIENT_ID: 'pda-local-test-client',
      COGNITO_DOMAIN: 'https://cognito.example.test',
    };
    const verified = jest.spyOn(CognitoVerifierService.prototype, 'verifyAccessToken');
    const fixtureClaims = (sub: string) =>
      ({ iss: issuer, sub }) as Awaited<ReturnType<CognitoVerifierService['verifyAccessToken']>>;
    verified.mockImplementation(async (token) =>
      fixtureClaims(token === 'admin-fixture' ? adminSub : memberSub),
    );
    let cognitoApp: INestApplication | undefined;
    try {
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
        ],
      }).compile();
      cognitoApp = module.createNestApplication({ logger: false });
      cognitoApp.useGlobalPipes(
        new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
      );
      await cognitoApp.listen(0, '127.0.0.1');
      const base = await cognitoApp.getUrl();
      const cognitoRequest = (
        path: string,
        method = 'GET',
        body?: object,
        token = 'admin-fixture',
      ) =>
        fetch(base + path, {
          method,
          body: body ? JSON.stringify(body) : undefined,
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(5000),
        });
      const member = {
        email: 'linked-viewer@example.test',
        fullName: 'Linked QA',
        role: 'VIEWER',
        cognitoSub: memberSub,
      };
      expect((await cognitoRequest('/auth/me', 'GET', undefined, 'member-fixture')).status).toBe(
        403,
      );
      const created = await expectJson<{ id: string }>(
        await cognitoRequest('/users', 'POST', member),
        201,
      );
      expect(
        await expectJson(await cognitoRequest('/auth/me', 'GET', undefined, 'member-fixture'), 200),
      ).toMatchObject({ id: created.id, role: 'VIEWER' });
      const listed = await expectJson<{ data: object[] }>(
        await cognitoRequest('/users?role=VIEWER&pageSize=100'),
        200,
      );
      expect(listed.data).toContainEqual(
        expect.objectContaining({
          id: created.id,
          isCognitoLinked: true,
          cognitoEmail: member.email,
        }),
      );
      expect(
        (await cognitoRequest('/users', 'POST', { ...member, cognitoSub: randomUUID() })).status,
      ).toBe(409);
      expect(
        (await cognitoRequest('/users', 'POST', { ...member, email: 'another@example.test' }))
          .status,
      ).toBe(409);
      expect(
        (await cognitoRequest(`/users/${admin.id}/role`, 'PATCH', { role: 'VIEWER' })).status,
      ).toBe(409);
      expect(
        (await cognitoRequest(`/users/${randomUUID()}/role`, 'PATCH', { role: 'VIEWER' })).status,
      ).toBe(404);
      expect(
        (await cognitoRequest(`/users/${created.id}/role`, 'PATCH', { role: 'CAREGIVER' })).status,
      ).toBe(200);
      expect(
        await expectJson(await cognitoRequest('/auth/me', 'GET', undefined, 'member-fixture'), 200),
      ).toMatchObject({ id: created.id, role: 'CAREGIVER' });
      const audit = await pool.query(
        "SELECT action,actor_user_id FROM audit_logs WHERE entity_id=$1 AND action IN ('USER_CREATED','USER_ROLE_UPDATED')",
        [created.id],
      );
      expect(audit.rows).toHaveLength(2);
      expect(audit.rows).toEqual(
        expect.arrayContaining([
          { action: 'USER_CREATED', actor_user_id: admin.id },
          { action: 'USER_ROLE_UPDATED', actor_user_id: admin.id },
        ]),
      );
    } finally {
      verified.mockRestore();
      await cognitoApp?.close();
    }
  });
});
