import childProcess, { type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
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
import { CameraSourcesModule } from '../../../src/camera-sources/camera-sources.module';
import { CameraSourcesRepository } from '../../../src/camera-sources/camera-sources.repository';
import { FfmpegSourceRunnerService } from '../../../src/camera-sources/ffmpeg-source-runner.service';
import { MediaMtxService } from '../../../src/camera-sources/media-mtx.service';
import { CamerasModule } from '../../../src/cameras/cameras.module';
import { CamerasRepository } from '../../../src/cameras/cameras.repository';
import type { CameraSourceType } from '../../../src/cameras/cameras.types';
import { DatabaseModule, PG_POOL } from '../../../src/database/database.module';
import { FrigateModule } from '../../../src/frigate/frigate.module';
import { StorageModule } from '../../../src/storage/storage.module';

const POSTGRES_PORT = 5432;
const CONTAINER_STARTUP_TIMEOUT_MS = 120_000;
const TEST_PASSWORD = 'Cam-live-integration-password';
const MEDIAMTX_PUBLISH_USER = 'cam-internal';
const MEDIAMTX_PUBLISH_PASS = 'isolated-publish-secret';

interface Actor {
  id: string;
  email: string;
  token: string;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  token?: string;
  body?: object;
}

interface FakeFfmpegProcess extends EventEmitter {
  pid: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  stderr: EventEmitter;
  kill: jest.Mock<boolean, [NodeJS.Signals | number | undefined]>;
}

interface SpawnedFfmpegRun {
  pid: number;
  args: string[];
  process: FakeFfmpegProcess;
}

interface ProbeStreamSpec {
  codec_name: string;
  width: number;
  height: number;
}

interface CameraSourceRow {
  source_type: CameraSourceType;
  rtsp_url: string | null;
  video_object_key: string | null;
  video_original_name: string | null;
  video_loop: boolean;
  transport: 'TCP' | 'UDP';
  status: string;
  last_error_code: string | null;
  last_error_message: string | null;
  process_id: string | null;
}

async function runMigrations(databaseUrl: string): Promise<void> {
  const migrationPool = new Pool({ connectionString: databaseUrl });
  try {
    const migrationsDirectory = resolve(__dirname, '../../../../../db/migrations');
    const files = (await readdir(migrationsDirectory))
      .filter((name) => name.endsWith('.sql'))
      .sort();
    for (const file of files) {
      const sql = await readFile(resolve(migrationsDirectory, file), 'utf8');
      await migrationPool.query(sql);
    }
  } finally {
    await migrationPool.end();
  }
}

async function expectJson<T>(response: Response, status: number): Promise<T> {
  expect(response.status).toBe(status);
  return (await response.json()) as T;
}

describe('Camera sources & live auth integration with migrated PostgreSQL', () => {
  jest.setTimeout(CONTAINER_STARTUP_TIMEOUT_MS);

  let postgres: StartedTestContainer | undefined;
  let app: INestApplication | undefined;
  let frigate: Server | undefined;
  let pool: Pool;
  let origin: string;
  let videoDirectory: string | undefined;
  let passwordHash: string;

  let camerasRepository: CamerasRepository;
  let cameraSourcesRepository: CameraSourcesRepository;
  let ffmpegRunner: FfmpegSourceRunnerService;
  let mediaMtxService: MediaMtxService;

  let owner: Actor;
  let viewer: Actor;
  let other: Actor;

  let frigateRaw = 'cameras: {}\n';
  let frigateStartedAt = 1_000;
  let frigateCameraFps: Record<string, number> = {};

  let nextFakePid = 41_000;
  let spawnedFfmpegRuns: SpawnedFfmpegRun[] = [];
  let ffprobeCalls: string[][] = [];
  let probeStream: ProbeStreamSpec = { codec_name: 'h264', width: 1280, height: 720 };
  let spawnSpy: jest.SpyInstance | undefined;
  let spawnSyncSpy: jest.SpyInstance | undefined;

  function createFakeFfmpegProcess(args: readonly string[]): ChildProcess {
    const pid = nextFakePid++;
    const emitter = new EventEmitter();
    const fakeProcess: FakeFfmpegProcess = Object.assign(emitter, {
      pid,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stderr: new EventEmitter(),
      kill: jest.fn<boolean, [NodeJS.Signals | number | undefined]>((signal) => {
        if (fakeProcess.exitCode !== null) return true;
        const resolvedSignal: NodeJS.Signals = typeof signal === 'string' ? signal : 'SIGTERM';
        fakeProcess.exitCode = 0;
        fakeProcess.signalCode = resolvedSignal;
        fakeProcess.emit('exit', 0, resolvedSignal);
        return true;
      }),
    });

    spawnedFfmpegRuns.push({
      pid,
      args: [...args],
      process: fakeProcess,
    });
    queueMicrotask(() => {
      fakeProcess.emit('spawn');
    });

    return fakeProcess as unknown as ChildProcess;
  }

  function isStringArray(value: unknown): value is readonly string[] {
    return Array.isArray(value);
  }

  function installProcessBoundarySpies(): void {
    const actualSpawn = childProcess.spawn;
    const actualSpawnSync = childProcess.spawnSync;

    spawnSpy = jest.spyOn(childProcess, 'spawn').mockImplementation(((
      command: string,
      argsOrOptions?: readonly string[] | childProcess.SpawnOptions,
      maybeOptions?: childProcess.SpawnOptions,
    ): ChildProcess => {
      if (command !== 'ffmpeg') {
        if (isStringArray(argsOrOptions)) {
          return actualSpawn(command, argsOrOptions, maybeOptions ?? {});
        }
        return actualSpawn(command, (argsOrOptions ?? {}) as childProcess.SpawnOptions);
      }
      const args = isStringArray(argsOrOptions) ? argsOrOptions : [];
      return createFakeFfmpegProcess(args);
    }) as unknown as typeof childProcess.spawn);

    spawnSyncSpy = jest.spyOn(childProcess, 'spawnSync').mockImplementation(((
      command: string,
      argsOrOptions?: readonly string[] | childProcess.SpawnSyncOptions,
      maybeOptions?: childProcess.SpawnSyncOptions,
    ): childProcess.SpawnSyncReturns<string | Buffer> => {
      if (command !== 'ffprobe') {
        if (isStringArray(argsOrOptions)) {
          return actualSpawnSync(command, argsOrOptions, maybeOptions);
        }
        return actualSpawnSync(command, argsOrOptions as childProcess.SpawnSyncOptions | undefined);
      }
      const args = isStringArray(argsOrOptions) ? argsOrOptions : [];
      ffprobeCalls.push([...args]);
      const stdout = JSON.stringify({ streams: [probeStream] });
      return {
        pid: 1,
        output: ['', stdout, ''],
        stdout,
        stderr: '',
        status: 0,
        signal: null,
      };
    }) as unknown as typeof childProcess.spawnSync);
  }

  function request(path: string, options: RequestOptions = {}): Promise<Response> {
    const { token, body, method = 'GET' } = options;
    const multipart = body instanceof FormData;
    return fetch(origin + path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}),
      },
      body: multipart ? body : body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
  }

  async function seedActor(
    email: string,
    role: UserRole,
    householdOwnerId?: string,
  ): Promise<Actor> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role, household_owner_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id;`,
      [email, passwordHash, `Live Test ${role}`, role, householdOwnerId ?? null],
    );
    const id = rows[0]?.id;
    if (!id) {
      throw new Error(`Không tạo được actor ${email}`);
    }

    const loginResponse = await request('/auth/login', {
      method: 'POST',
      body: { email, password: TEST_PASSWORD },
    });
    const tokens = await expectJson<{ accessToken: string }>(loginResponse, 200);
    return { id, email, token: tokens.accessToken };
  }

  async function seedCamera(options: {
    ownerUserId: string;
    slug: string;
    isEnabled?: boolean;
    sourceType?: CameraSourceType;
    rtspUrl?: string | null;
    sourceStatus?: string;
    videoObjectKey?: string | null;
  }): Promise<string> {
    const isEnabled = options.isEnabled ?? true;
    const sourceType = options.sourceType ?? 'RTSP';
    const rtspUrl =
      options.rtspUrl === undefined ? `rtsp://192.0.2.50:554/${options.slug}` : options.rtspUrl;
    const sourceStatus = options.sourceStatus ?? (isEnabled ? 'ONLINE' : 'STOPPED');

    const { rows: devices } = await pool.query<{ id: string }>(
      `INSERT INTO devices (owner_user_id, name, device_type, status)
       VALUES ($1, $2, 'EDGE_GATEWAY', 'ONLINE')
       RETURNING id;`,
      [options.ownerUserId, `Gateway ${options.slug}`],
    );
    const deviceId = devices[0]!.id;

    const { rows: cameras } = await pool.query<{ id: string }>(
      `INSERT INTO cameras (device_id, name, slug, rtsp_url, is_enabled)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id;`,
      [
        deviceId,
        `Camera ${options.slug}`,
        options.slug,
        rtspUrl ?? `rtsp://127.0.0.1:8554/${options.slug}`,
        isEnabled,
      ],
    );
    const cameraId = cameras[0]!.id;

    await pool.query(
      `INSERT INTO camera_sources (
         camera_id, source_type, rtsp_url, video_object_key, status
       ) VALUES ($1, $2::camera_source_type_enum, $3, $4, $5::camera_source_status_enum);`,
      [
        cameraId,
        sourceType,
        sourceType === 'RTSP' ? rtspUrl : null,
        options.videoObjectKey ?? null,
        sourceStatus,
      ],
    );

    return cameraId;
  }

  async function findCameraSourceRow(cameraId: string): Promise<CameraSourceRow> {
    const result = await pool.query<CameraSourceRow>(
      `SELECT source_type, rtsp_url, video_object_key, video_original_name,
              video_loop, transport, status, last_error_code, last_error_message, process_id
       FROM camera_sources
       WHERE camera_id = $1;`,
      [cameraId],
    );
    const row = result.rows[0];
    if (!row) {
      throw new Error(`Không tìm thấy camera_sources cho camera ${cameraId}`);
    }
    return row;
  }

  beforeAll(async () => {
    postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'camerai_cam_live_test',
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'isolated-fixture',
      })
      .withExposedPorts(POSTGRES_PORT)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .withStartupTimeout(CONTAINER_STARTUP_TIMEOUT_MS)
      .start();

    const databaseUrl = `postgresql://postgres:isolated-fixture@${postgres.getHost()}:${postgres.getMappedPort(POSTGRES_PORT)}/camerai_cam_live_test`;
    await runMigrations(databaseUrl);

    frigate = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url?.startsWith('/api/config/save')) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.from(chunk));
        }
        frigateRaw = Buffer.concat(chunks).toString('utf8');
        frigateStartedAt += 10;
        res.writeHead(200).end();
        return;
      }
      if (req.url === '/api/config/raw') {
        res.writeHead(200).end(frigateRaw);
        return;
      }
      if (req.url === '/api/config') {
        res
          .writeHead(200, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(YAML.parse(frigateRaw)));
        return;
      }
      const camerasPayload = Object.fromEntries(
        Object.entries(frigateCameraFps).map(([slug, fps]) => [slug, { camera_fps: fps }]),
      );
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          service: { uptime: 1, last_updated: frigateStartedAt + 1 },
          cameras: camerasPayload,
        }),
      );
    });
    await new Promise<void>((ready) => frigate!.listen(0, '127.0.0.1', ready));

    videoDirectory = await mkdtemp(join(tmpdir(), 'cam-sources-live-'));
    const example = parseEnv(
      await readFile(resolve(__dirname, '../../../../../.env.example'), 'utf8'),
    );

    const settings = {
      ...example,
      DATABASE_URL: databaseUrl,
      AUTH_PROVIDER: 'jwt',
      JWT_SECRET: randomUUID(),
      JWT_ACCESS_TTL: '3600',
      JWT_REFRESH_TTL: '7200',
      LOGIN_MAX_ATTEMPTS: '5',
      LOGIN_LOCK_MINUTES: '15',
      FRIGATE_URL: `http://127.0.0.1:${(frigate.address() as AddressInfo).port}`,
      FRIGATE_SYNC_TIMEOUT_MS: '2000',
      CAMERA_VIDEO_STORAGE_PATH: videoDirectory,
      CAMERA_SOURCE_START_TIMEOUT_MS: '600',
      CAMERA_SOURCE_STOP_TIMEOUT_MS: '500',
      CAMERA_SOURCE_MAX_RETRIES: '2',
      CAMERA_SOURCE_RETRY_DELAY_MS: '200',
      CAMERA_OFFLINE_GRACE_MS: '50',
      MEDIAMTX_RTSP_URL: 'rtsp://127.0.0.1:8554',
      MEDIAMTX_WEBRTC_URL: 'http://127.0.0.1:8889',
      MEDIAMTX_PUBLISH_USERNAME: MEDIAMTX_PUBLISH_USER,
      MEDIAMTX_PUBLISH_PASSWORD: MEDIAMTX_PUBLISH_PASS,
      STORAGE_PROVIDER: 'minio',
      STORAGE_BUCKET: 'camerai-media',
      MINIO_ENDPOINT: 'http://127.0.0.1:1',
      MINIO_ROOT_PASSWORD: 'isolated-fixture',
    };

    installProcessBoundarySpies();

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          load: [(): Record<string, string | undefined> => settings],
        }),
        DatabaseModule,
        AuthModule,
        StorageModule,
        FrigateModule,
        CameraSourcesModule,
        CamerasModule,
      ],
    }).compile();

    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.listen(0, '127.0.0.1');

    origin = `${await app.getUrl()}/api/v1`;
    pool = app.get<Pool>(PG_POOL);
    camerasRepository = app.get(CamerasRepository);
    cameraSourcesRepository = app.get(CameraSourcesRepository);
    ffmpegRunner = app.get(FfmpegSourceRunnerService);
    mediaMtxService = app.get(MediaMtxService);

    passwordHash = await hash(TEST_PASSWORD);
    owner = await seedActor('live-owner@example.test', 'CAREGIVER');
    viewer = await seedActor('live-viewer@example.test', 'VIEWER', owner.id);
    other = await seedActor('live-other@example.test', 'CAREGIVER');
  });

  beforeEach(() => {
    spawnedFfmpegRuns = [];
    ffprobeCalls = [];
    probeStream = { codec_name: 'h264', width: 1280, height: 720 };
    frigateCameraFps = {};
  });

  afterEach(async () => {
    await ffmpegRunner?.cleanup();
  });

  afterAll(async () => {
    try {
      await ffmpegRunner?.cleanup();
    } finally {
      spawnSpy?.mockRestore();
      spawnSyncSpy?.mockRestore();
      try {
        await app?.close();
      } finally {
        try {
          if (frigate) {
            await new Promise<void>((done) => frigate!.close(() => done()));
          }
        } finally {
          try {
            await postgres?.stop();
          } finally {
            if (videoDirectory) {
              await rm(videoDirectory, { recursive: true, force: true });
            }
          }
        }
      }
    }
  });

  it('PDA-CAM-007 keeps repeated disable on a disabled camera idempotent without spawning runners', async () => {
    const cameraId = await seedCamera({
      ownerUserId: owner.id,
      slug: 'cam_disable_idem',
      isEnabled: false,
      sourceType: 'RTSP',
      rtspUrl: 'rtsp://192.0.2.10:554/stream',
      sourceStatus: 'STOPPED',
    });

    const first = await expectJson<{ isEnabled: boolean; runtimeStatus: string }>(
      await request(`/cameras/${cameraId}/state`, {
        method: 'PUT',
        token: owner.token,
        body: { isEnabled: false },
      }),
      200,
    );
    const second = await expectJson<{ isEnabled: boolean; runtimeStatus: string }>(
      await request(`/cameras/${cameraId}/state`, {
        method: 'PUT',
        token: owner.token,
        body: { isEnabled: false },
      }),
      200,
    );

    expect(first).toMatchObject({ isEnabled: false, runtimeStatus: 'DISABLED' });
    expect(second).toMatchObject({ isEnabled: false, runtimeStatus: 'DISABLED' });
    expect(spawnedFfmpegRuns).toHaveLength(0);
    expect(ffmpegRunner.isRunning(cameraId)).toBe(false);

    const dbRow = await findCameraSourceRow(cameraId);
    expect(dbRow).toMatchObject({ status: 'STOPPED', process_id: null });
    const camera = await camerasRepository.findById(cameraId);
    expect(camera?.is_enabled).toBe(false);
  });

  it('PDA-CAM-007-02 converges concurrent enable state requests without spawning duplicate runners', async () => {
    const slug = 'cam_concurrent_enable';
    const cameraId = await seedCamera({
      ownerUserId: owner.id,
      slug,
      isEnabled: false,
      sourceType: 'RTSP',
      rtspUrl: 'rtsp://192.0.2.11:554/live',
      sourceStatus: 'STOPPED',
    });
    frigateCameraFps[slug] = 5;

    const sendEnable = (): Promise<Response> =>
      request(`/cameras/${cameraId}/state`, {
        method: 'PUT',
        token: owner.token,
        body: { isEnabled: true },
      });

    const replies = await Promise.all([sendEnable(), sendEnable()]);
    expect(replies.map((res) => res.status).sort((a, b) => a - b)).toEqual([200, 409]);

    const winner = replies.find((res) => res.status === 200);
    expect(winner).toBeDefined();
    expect(await winner!.json()).toMatchObject({
      id: cameraId,
      isEnabled: true,
      runtimeStatus: 'ONLINE',
    });

    const loser = replies.find((res) => res.status === 409);
    expect(await loser!.json()).toMatchObject({
      error: { code: 'CAMERA_ALREADY_TRANSITIONING' },
    });

    expect(spawnedFfmpegRuns).toHaveLength(1);
    expect(ffmpegRunner.isRunning(cameraId)).toBe(true);

    // Subsequent enable on already-enabled camera remains idempotent with no second runner.
    const followUp = await expectJson<{ isEnabled: boolean; runtimeStatus: string }>(
      await sendEnable(),
      200,
    );
    expect(followUp).toMatchObject({ isEnabled: true, runtimeStatus: 'ONLINE' });
    expect(spawnedFfmpegRuns).toHaveLength(1);

    const dbRow = await findCameraSourceRow(cameraId);
    expect(dbRow).toMatchObject({
      source_type: 'RTSP',
      status: 'ONLINE',
      process_id: String(spawnedFfmpegRuns[0]?.pid),
    });
  });

  it('PDA-CAM-011 switches RTSP A -> RTSP B and VIDEO_FILE -> RTSP C cleanly across DB and runner', async () => {
    const slug = 'cam_source_switch';
    const rtspA = 'rtsp://192.0.2.20:554/stream_a';
    const rtspB = 'rtsp://192.0.2.21:554/stream_b';
    const rtspC = 'rtsp://192.0.2.22:554/stream_c';

    const cameraId = await seedCamera({
      ownerUserId: owner.id,
      slug,
      isEnabled: true,
      sourceType: 'RTSP',
      rtspUrl: rtspA,
      sourceStatus: 'ONLINE',
    });

    // 1. RTSP A -> RTSP B (UDP)
    const switchedToB = await expectJson<{
      sourceType: string;
      rtspUrl: string;
      transport: string;
    }>(
      await request(`/cameras/${cameraId}/source`, {
        method: 'PUT',
        token: owner.token,
        body: { sourceType: 'RTSP', rtspUrl: rtspB, transport: 'UDP' },
      }),
      200,
    );
    expect(switchedToB).toMatchObject({
      sourceType: 'RTSP',
      rtspUrl: rtspB,
      transport: 'UDP',
    });
    expect(spawnedFfmpegRuns).toHaveLength(1);
    expect(spawnedFfmpegRuns[0]?.args).toEqual(
      expect.arrayContaining(['-rtsp_transport', 'udp', '-i', rtspB, '-c:v', 'copy']),
    );

    const afterSwitchB = await findCameraSourceRow(cameraId);
    expect(afterSwitchB).toMatchObject({
      source_type: 'RTSP',
      rtsp_url: rtspB,
      transport: 'UDP',
      status: 'STARTING',
      process_id: String(spawnedFfmpegRuns[0]?.pid),
    });

    // 2. Upload VIDEO_FILE (replaces RTSP B runner) -> then switch VIDEO_FILE -> RTSP C
    const form = new FormData();
    form.set('file', new Blob(['video fixture'], { type: 'video/mp4' }), 'switch-clip.mp4');
    form.set('loop', 'true');
    const uploaded = await expectJson<{ sourceType: string; videoOriginalName: string }>(
      await request(`/cameras/${cameraId}/source/video`, {
        method: 'POST',
        token: owner.token,
        body: form,
      }),
      201,
    );
    expect(uploaded).toMatchObject({
      sourceType: 'VIDEO_FILE',
      videoOriginalName: 'switch-clip.mp4',
    });
    expect(spawnedFfmpegRuns).toHaveLength(2);
    expect(spawnedFfmpegRuns[0]?.process.kill).toHaveBeenCalledWith('SIGTERM');

    const switchedToC = await expectJson<{
      sourceType: string;
      rtspUrl: string;
      videoOriginalName: string | null;
      transport: string;
    }>(
      await request(`/cameras/${cameraId}/source`, {
        method: 'PUT',
        token: owner.token,
        body: { sourceType: 'RTSP', rtspUrl: rtspC, transport: 'TCP' },
      }),
      200,
    );
    expect(switchedToC).toMatchObject({
      sourceType: 'RTSP',
      rtspUrl: rtspC,
      videoOriginalName: null,
      transport: 'TCP',
    });
    expect(spawnedFfmpegRuns).toHaveLength(3);
    expect(spawnedFfmpegRuns[1]?.process.kill).toHaveBeenCalledWith('SIGTERM');
    expect(spawnedFfmpegRuns[2]?.args).toEqual(
      expect.arrayContaining(['-rtsp_transport', 'tcp', '-i', rtspC, '-c:v', 'copy']),
    );

    const afterSwitchC = await findCameraSourceRow(cameraId);
    expect(afterSwitchC).toMatchObject({
      source_type: 'RTSP',
      rtsp_url: rtspC,
      transport: 'TCP',
      status: 'STARTING',
      process_id: String(spawnedFfmpegRuns[2]?.pid),
    });

    const aggregate = await camerasRepository.findById(cameraId);
    expect(aggregate).toMatchObject({
      source_type_val: 'RTSP',
      source_rtsp_url: rtspC,
      source_status: 'STARTING',
      sync_status: 'SYNCED',
    });
    expect((aggregate?.config_version ?? 0) > 1).toBe(true);

    const cameraDto = await expectJson<{
      id: string;
      sourceType: string;
      frigateSync: { status: string };
    }>(await request(`/cameras/${cameraId}`, { token: owner.token }), 200);
    expect(cameraDto).toMatchObject({
      id: cameraId,
      sourceType: 'RTSP',
      frigateSync: { status: 'SYNCED' },
    });
  });

  it('PDA-CAM-011-02 PDA-CAM-011-03 rejects unconfigured video and reports VIDEO_NOT_FOUND when the uploaded file is missing on disk', async () => {
    // Unconfigured VIDEO_FILE (video_object_key = null)
    const unconfiguredCameraId = await seedCamera({
      ownerUserId: owner.id,
      slug: 'cam_missing_key',
      isEnabled: false,
      sourceType: 'VIDEO_FILE',
      videoObjectKey: null,
      sourceStatus: 'NOT_CONFIGURED',
    });

    const enableWithoutVideo = await expectJson<{ error: { code: string } }>(
      await request(`/cameras/${unconfiguredCameraId}/state`, {
        method: 'PUT',
        token: owner.token,
        body: { isEnabled: true },
      }),
      400,
    );
    expect(enableWithoutVideo.error.code).toBe('SOURCE_NOT_CONFIGURED');

    const startWithoutVideo = await expectJson<{ error: { code: string } }>(
      await request(`/cameras/${unconfiguredCameraId}/source/start`, {
        method: 'POST',
        token: owner.token,
      }),
      400,
    );
    expect(startWithoutVideo.error.code).toBe('SOURCE_NOT_CONFIGURED');

    // Uploaded video deleted from storage directory before start
    const slug = 'cam_missing_file';
    const cameraId = await seedCamera({
      ownerUserId: owner.id,
      slug,
      isEnabled: false,
      sourceType: 'RTSP',
      sourceStatus: 'STOPPED',
    });

    const form = new FormData();
    form.set('file', new Blob(['ephemeral video'], { type: 'video/mp4' }), 'ephemeral.mp4');
    form.set('loop', 'true');
    const uploadRes = await request(`/cameras/${cameraId}/source/video`, {
      method: 'POST',
      token: owner.token,
      body: form,
    });
    expect(uploadRes.status).toBe(201);

    const rowBeforeDelete = await findCameraSourceRow(cameraId);
    expect(rowBeforeDelete.video_object_key).toBeTruthy();
    await rm(join(videoDirectory!, rowBeforeDelete.video_object_key!), { force: true });

    await pool.query('UPDATE cameras SET is_enabled = true WHERE id = $1;', [cameraId]);
    frigateCameraFps[slug] = 0;

    const startMissing = await expectJson<{
      status: string;
      lastErrorCode: string | null;
      lastErrorMessage: string | null;
    }>(
      await request(`/cameras/${cameraId}/source/start`, {
        method: 'POST',
        token: owner.token,
      }),
      201,
    );
    expect(startMissing).toMatchObject({
      status: 'FAILED',
      lastErrorCode: 'VIDEO_NOT_FOUND',
    });
    expect(spawnedFfmpegRuns).toHaveLength(0);

    const runtimeStatus = await expectJson<{
      runtimeStatus: string;
      isPublishing: boolean;
      details: { sourceType: string; errorCode: string | null };
    }>(await request(`/cameras/${cameraId}/runtime-status`, { token: owner.token }), 200);
    expect(runtimeStatus).toMatchObject({
      runtimeStatus: 'FAILED',
      isPublishing: false,
      details: {
        sourceType: 'VIDEO_FILE',
        errorCode: 'VIDEO_NOT_FOUND',
      },
    });

    const dbRow = await findCameraSourceRow(cameraId);
    expect(dbRow).toMatchObject({
      status: 'FAILED',
      last_error_code: 'VIDEO_NOT_FOUND',
      process_id: null,
    });
  });

  it('PDA-CAM-015 PDA-CAM-018 handles single-run video EOF cleanly without retry and removes file on delete', async () => {
    const slug = 'cam_video_eof';
    const cameraId = await seedCamera({
      ownerUserId: owner.id,
      slug,
      isEnabled: true,
      sourceType: 'RTSP',
      sourceStatus: 'ONLINE',
    });
    frigateCameraFps[slug] = 5;

    const form = new FormData();
    form.set('file', new Blob(['single run video'], { type: 'video/mp4' }), 'single-run.mp4');
    form.set('loop', 'false');

    const uploaded = await expectJson<{
      sourceType: string;
      videoLoop: boolean;
      status: string;
    }>(
      await request(`/cameras/${cameraId}/source/video`, {
        method: 'POST',
        token: owner.token,
        body: form,
      }),
      201,
    );
    expect(uploaded).toMatchObject({
      sourceType: 'VIDEO_FILE',
      videoLoop: false,
      status: 'STARTING',
    });
    expect(spawnedFfmpegRuns).toHaveLength(1);
    expect(spawnedFfmpegRuns[0]?.args).not.toContain('-stream_loop');

    const waitForRuntimeStatus = async (
      targetCameraId: string,
      expectedStatus: string,
      timeoutMs = 3_000,
    ): Promise<{ runtimeStatus: string; isPublishing: boolean }> => {
      const deadline = Date.now() + timeoutMs;
      let latest = { runtimeStatus: 'UNKNOWN', isPublishing: false };
      while (Date.now() < deadline) {
        latest = await expectJson<{ runtimeStatus: string; isPublishing: boolean }>(
          await request(`/cameras/${targetCameraId}/runtime-status`, { token: owner.token }),
          200,
        );
        if (latest.runtimeStatus === expectedStatus) {
          return latest;
        }
        await delay(250);
      }
      throw new Error(
        `Timed out waiting for runtimeStatus=${expectedStatus}, last=${JSON.stringify(latest)}`,
      );
    };

    const onlineStatus = await waitForRuntimeStatus(cameraId, 'ONLINE');
    expect(onlineStatus).toMatchObject({ runtimeStatus: 'ONLINE', isPublishing: true });

    // Simulate clean EOF (exit code 0) and Frigate frame stream dropping to 0.
    const run = spawnedFfmpegRuns[0]!;
    run.process.exitCode = 0;
    run.process.emit('exit', 0, null);
    frigateCameraFps[slug] = 0;

    expect(ffmpegRunner.isRunning(cameraId)).toBe(false);

    // Wait past FRIGATE_STATS_CACHE_TTL_MS (1500ms) and CAMERA_OFFLINE_GRACE_MS (50ms).
    const eofStatus = await waitForRuntimeStatus(cameraId, 'OFFLINE');
    expect(spawnedFfmpegRuns).toHaveLength(1);
    expect(eofStatus).toMatchObject({ runtimeStatus: 'OFFLINE', isPublishing: false });

    const dbRowAfterEof = await findCameraSourceRow(cameraId);
    expect(dbRowAfterEof).toMatchObject({
      source_type: 'VIDEO_FILE',
      video_loop: false,
      status: 'OFFLINE',
      process_id: null,
    });
    const storedKey = dbRowAfterEof.video_object_key!;
    expect(await readdir(videoDirectory!)).toContain(storedKey);

    // PDA-CAM-018: delete removes the uploaded file and resets camera_sources to NOT_CONFIGURED.
    expect(
      (
        await request(`/cameras/${cameraId}/source/video`, {
          method: 'DELETE',
          token: owner.token,
        })
      ).status,
    ).toBe(204);
    expect(await readdir(videoDirectory!)).not.toContain(storedKey);
    const dbRowAfterDelete = await findCameraSourceRow(cameraId);
    expect(dbRowAfterDelete).toMatchObject({
      status: 'NOT_CONFIGURED',
    });
  });

  it('PDA-CAM-018 clears video_object_key and video_original_name in camera_sources when deleting video', async () => {
    const cameraId = await seedCamera({
      ownerUserId: owner.id,
      slug: 'cam_delete_key_defect',
      isEnabled: false,
      sourceType: 'RTSP',
      sourceStatus: 'STOPPED',
    });

    const form = new FormData();
    form.set('file', new Blob(['defect check video'], { type: 'video/mp4' }), 'defect-check.mp4');
    form.set('loop', 'true');
    expect(
      (
        await request(`/cameras/${cameraId}/source/video`, {
          method: 'POST',
          token: owner.token,
          body: form,
        })
      ).status,
    ).toBe(201);

    expect(
      (
        await request(`/cameras/${cameraId}/source/video`, {
          method: 'DELETE',
          token: owner.token,
        })
      ).status,
    ).toBe(204);

    const dbRowAfterDelete = await findCameraSourceRow(cameraId);
    expect(dbRowAfterDelete).toMatchObject({
      video_object_key: null,
      video_original_name: null,
      status: 'NOT_CONFIGURED',
    });
  });

  it('PDA-LIVE-005 authorizes valid publish/read MediaMTX tokens against real DB state and rejects expired/wrong-path/disabled/cross-household requests', async () => {
    const slugWebcam = 'cam_live_auth';
    const slugOther = 'cam_live_other';
    const camWebcamId = await seedCamera({
      ownerUserId: owner.id,
      slug: slugWebcam,
      isEnabled: true,
      sourceType: 'BROWSER_WEBCAM',
      sourceStatus: 'STARTING',
    });
    await seedCamera({
      ownerUserId: other.id,
      slug: slugOther,
      isEnabled: true,
      sourceType: 'BROWSER_WEBCAM',
      sourceStatus: 'ONLINE',
    });
    await pool.query(
      `INSERT INTO camera_access_grants (user_id, camera_id, can_live, can_playback)
       VALUES ($1, $2, true, false);`,
      [viewer.id, camWebcamId],
    );

    const authorize = (body: object): Promise<Response> =>
      request('/mediamtx/authorize', { method: 'POST', body });

    // 1. WebRTC publish token validation
    const publishSession = await expectJson<{ token: string; streamKey: string }>(
      await request(`/cameras/${camWebcamId}/source/browser-session`, {
        method: 'POST',
        token: owner.token,
      }),
      201,
    );
    expect(publishSession.streamKey).toBe(slugWebcam);

    expect(
      (
        await authorize({
          action: 'publish',
          protocol: 'webrtc',
          path: slugWebcam,
          token: publishSession.token,
        })
      ).status,
    ).toBe(204);

    // Wrong camera path -> 401
    expect(
      (
        await authorize({
          action: 'publish',
          protocol: 'webrtc',
          path: slugOther,
          token: publishSession.token,
        })
      ).status,
    ).toBe(401);

    // Expired publish token -> 401 (simulated without waiting 10 minutes)
    const futureNow = Date.now() + 15 * 60 * 1000;
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(futureNow);
    try {
      expect(
        (
          await authorize({
            action: 'publish',
            protocol: 'webrtc',
            path: slugWebcam,
            token: publishSession.token,
          })
        ).status,
      ).toBe(401);
    } finally {
      nowSpy.mockRestore();
    }

    // Re-issue publish token, verify 204, then disable camera -> 401
    const freshPublish = await expectJson<{ token: string }>(
      await request(`/cameras/${camWebcamId}/source/browser-session`, {
        method: 'POST',
        token: owner.token,
      }),
      201,
    );
    expect(
      (
        await authorize({
          action: 'publish',
          protocol: 'webrtc',
          path: slugWebcam,
          token: freshPublish.token,
        })
      ).status,
    ).toBe(204);

    // 2. WebRTC read token validation via debug-stream + MediaMTX query payload
    const debugStream = await expectJson<{ streamUrl: string }>(
      await request(`/cameras/${camWebcamId}/debug-stream`, { token: viewer.token }),
      200,
    );
    const readToken = new URL(debugStream.streamUrl).searchParams.get('token');
    expect(readToken).toBeTruthy();

    expect(
      (
        await authorize({
          action: 'read',
          protocol: 'webrtc',
          path: slugWebcam,
          query: `token=${encodeURIComponent(readToken!)}`,
        })
      ).status,
    ).toBe(204);

    // Wrong path -> 401
    expect(
      (
        await authorize({
          action: 'read',
          protocol: 'webrtc',
          path: slugOther,
          token: readToken,
        })
      ).status,
    ).toBe(401);

    // Cross-household actor -> 401 via real PostgreSQL can_access_camera check
    const crossHouseholdRead = mediaMtxService.createBrowserReadSession(
      slugWebcam,
      camWebcamId,
      other.id,
    );
    expect(
      (
        await authorize({
          action: 'read',
          protocol: 'webrtc',
          path: slugWebcam,
          token: crossHouseholdRead.token,
        })
      ).status,
    ).toBe(401);
    expect(await cameraSourcesRepository.isEnabledMediaPath(slugWebcam, 'read', other.id)).toBe(
      false,
    );

    // Disabled camera -> both read and internal RTSP reject with 401
    await expectJson(
      await request(`/cameras/${camWebcamId}/state`, {
        method: 'PUT',
        token: owner.token,
        body: { isEnabled: false },
      }),
      200,
    );
    expect(
      (
        await authorize({
          action: 'read',
          protocol: 'webrtc',
          path: slugWebcam,
          token: readToken,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await authorize({
          action: 'read',
          protocol: 'rtsp',
          path: slugWebcam,
          user: MEDIAMTX_PUBLISH_USER,
          password: MEDIAMTX_PUBLISH_PASS,
        })
      ).status,
    ).toBe(401);

    // Re-enable camera -> expired read token returns 401
    await expectJson(
      await request(`/cameras/${camWebcamId}/state`, {
        method: 'PUT',
        token: owner.token,
        body: { isEnabled: true },
      }),
      200,
    );
    const freshDebug = await expectJson<{ streamUrl: string }>(
      await request(`/cameras/${camWebcamId}/debug-stream`, { token: viewer.token }),
      200,
    );
    const freshReadToken = new URL(freshDebug.streamUrl).searchParams.get('token')!;
    const readFutureNow = Date.now() + 5 * 60 * 1000;
    const readNowSpy = jest.spyOn(Date, 'now').mockReturnValue(readFutureNow);
    try {
      expect(
        (
          await authorize({
            action: 'read',
            protocol: 'webrtc',
            path: slugWebcam,
            token: freshReadToken,
          })
        ).status,
      ).toBe(401);
    } finally {
      readNowSpy.mockRestore();
    }
  });

  it('PDA-LIVE-007 PDA-LIVE-008 selects HEVC transcode vs H.264 720p passthrough args and persists source state', async () => {
    const slug = 'cam_codec_pipeline';
    const cameraId = await seedCamera({
      ownerUserId: owner.id,
      slug,
      isEnabled: true,
      sourceType: 'RTSP',
      sourceStatus: 'ONLINE',
    });

    // PDA-LIVE-007: HEVC input -> transcode to 1280x720 libx264 ultrafast zerolatency yuv420p
    probeStream = { codec_name: 'hevc', width: 1280, height: 720 };
    const hevcForm = new FormData();
    hevcForm.set('file', new Blob(['hevc payload'], { type: 'video/mp4' }), 'hevc-camera.mp4');
    hevcForm.set('loop', 'true');

    const hevcRes = await expectJson<{ sourceType: string; videoOriginalName: string }>(
      await request(`/cameras/${cameraId}/source/video`, {
        method: 'POST',
        token: owner.token,
        body: hevcForm,
      }),
      201,
    );
    expect(hevcRes).toMatchObject({
      sourceType: 'VIDEO_FILE',
      videoOriginalName: 'hevc-camera.mp4',
    });

    expect(ffprobeCalls).toHaveLength(1);
    expect(spawnedFfmpegRuns).toHaveLength(1);
    const hevcArgs = spawnedFfmpegRuns[0]!.args;
    expect(hevcArgs).toEqual(
      expect.arrayContaining([
        '-re',
        '-stream_loop',
        '-1',
        '-vf',
        'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-f',
        'rtsp',
        '-rtsp_transport',
        'tcp',
      ]),
    );
    expect(hevcArgs.at(-1)).toContain(`/${slug}`);

    const hevcDbRow = await findCameraSourceRow(cameraId);
    expect(hevcDbRow).toMatchObject({
      source_type: 'VIDEO_FILE',
      video_original_name: 'hevc-camera.mp4',
      status: 'STARTING',
      process_id: String(spawnedFfmpegRuns[0]!.pid),
    });
    const oldVideoKey = hevcDbRow.video_object_key!;

    // PDA-LIVE-008: H.264 1280x720 input -> passthrough (-c:v copy, no libx264/scale filter)
    probeStream = { codec_name: 'h264', width: 1280, height: 720 };
    const h264Form = new FormData();
    h264Form.set('file', new Blob(['h264 payload'], { type: 'video/mp4' }), 'h264-720p.mp4');
    h264Form.set('loop', 'true');

    const h264Res = await expectJson<{ sourceType: string; videoOriginalName: string }>(
      await request(`/cameras/${cameraId}/source/video`, {
        method: 'POST',
        token: owner.token,
        body: h264Form,
      }),
      201,
    );
    expect(h264Res).toMatchObject({
      sourceType: 'VIDEO_FILE',
      videoOriginalName: 'h264-720p.mp4',
    });

    expect(ffprobeCalls).toHaveLength(2);
    expect(spawnedFfmpegRuns).toHaveLength(2);
    expect(spawnedFfmpegRuns[0]?.process.kill).toHaveBeenCalledWith('SIGTERM');

    const h264Args = spawnedFfmpegRuns[1]!.args;
    expect(h264Args).toEqual(
      expect.arrayContaining([
        '-re',
        '-stream_loop',
        '-1',
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-f',
        'rtsp',
        '-rtsp_transport',
        'tcp',
      ]),
    );
    expect(h264Args).not.toContain('libx264');
    expect(h264Args).not.toContain('-vf');

    const h264DbRow = await findCameraSourceRow(cameraId);
    expect(h264DbRow).toMatchObject({
      source_type: 'VIDEO_FILE',
      video_original_name: 'h264-720p.mp4',
      status: 'STARTING',
      process_id: String(spawnedFfmpegRuns[1]!.pid),
    });
    expect(h264DbRow.video_object_key).not.toBe(oldVideoKey);
    const storedFiles = await readdir(videoDirectory!);
    expect(storedFiles).toContain(h264DbRow.video_object_key!);
    expect(storedFiles).not.toContain(oldVideoKey);
  });
});
