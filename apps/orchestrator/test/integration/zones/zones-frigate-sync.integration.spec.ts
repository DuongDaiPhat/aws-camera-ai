import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { components } from '@cam/contracts';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { hash } from 'argon2';
import cookieParser from 'cookie-parser';
import { Pool } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import YAML from 'yaml';
import { AiResultOutboxService } from '../../../src/ai-results/ai-result-outbox.service';
import { AiResultValidator } from '../../../src/ai-results/ai-result.validator';
import { AiResultsRepository } from '../../../src/ai-results/ai-results.repository';
import { AiResultsService } from '../../../src/ai-results/ai-results.service';
import { AuthModule } from '../../../src/auth/auth.module';
import type { UserRole } from '../../../src/auth/auth.types';
import { CamerasRepository } from '../../../src/cameras/cameras.repository';
import { DatabaseModule, PG_POOL } from '../../../src/database/database.module';
import { DatabaseService } from '../../../src/database/database.service';
import { EventsRepository } from '../../../src/events/events.repository';
import { FrigateConfigService } from '../../../src/frigate/frigate-config.service';
import { FrigateDetectionTrackerService } from '../../../src/frigate/frigate-detection-tracker.service';
import { FrigateSyncService } from '../../../src/frigate/frigate-sync.service';
import { MqttConsumerService } from '../../../src/ingestion/mqtt-consumer.service';
import { ZoneResultProducerService } from '../../../src/ingestion/zone-result-producer.service';
import { EventMediaRepository } from '../../../src/media/event-media.repository';
import { MediaService } from '../../../src/media/media.service';
import type { IStorageService } from '../../../src/storage/storage.interface';
import { FrigateConfigSyncWorker } from '../../../src/zones/frigate-config-sync.worker';
import {
  getZonePolygonError,
  ZonePolygonConstraint,
} from '../../../src/zones/zone-geometry.validator';
import { ZoneScheduleService } from '../../../src/zones/zone-schedule.service';
import { ZonesModule } from '../../../src/zones/zones.module';
import { ZonesRepository } from '../../../src/zones/zones.repository';
import { ZonesService } from '../../../src/zones/zones.service';

type ZoneDto = components['schemas']['Zone'];

const POSTGRES_PORT = 5432;
const CONTAINER_STARTUP_TIMEOUT_MS = 120_000;
const SYNC_SETTLE_TIMEOUT_MS = 5_000;
const PASSWORD = 'Zones-integration-password';

interface Actor {
  id: string;
  email: string;
  token: string;
}

interface SeededCamera {
  deviceId: string;
  cameraId: string;
  slug: string;
}

interface ZoneDbRow {
  id: string;
  camera_id: string;
  name: string;
  slug: string;
  zone_type: 'RESTRICTED' | 'REST_AREA' | 'NORMAL';
  polygon: number[][];
  min_dwell_seconds: number;
  active_from: string | null;
  active_to: string | null;
  is_enabled: boolean;
}

interface FrigateSettingsRow {
  config_version: number;
  applied_version: number;
  sync_status: 'PENDING' | 'SYNCED' | 'FAILED';
  sync_error_code: string | null;
  sync_error_message: string | null;
  managed_zone_slugs: string[];
}

interface FrigateSyncJobDbRow {
  camera_id: string;
  target_version: number;
  status: 'PENDING' | 'SYNCED' | 'FAILED';
  attempt_count: number;
  last_error_code: string | null;
  last_error_message: string | null;
}

interface ParsedFrigateYaml {
  cameras?: Record<
    string,
    {
      enabled?: boolean;
      zones?: Record<
        string,
        {
          coordinates?: string;
          objects?: string[];
          loitering_time?: number;
        }
      >;
    }
  >;
}

interface HttpOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  token?: string;
  body?: object;
}

function createMemoryStorage(): IStorageService {
  const objects = new Map<string, Buffer>();
  return {
    async upload(key, body, contentType) {
      objects.set(key, Buffer.from(body));
      return {
        bucket: 'zones-integration-bucket',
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

async function runMigrations(pool: Pool): Promise<void> {
  const migrationsDirectory = resolve(__dirname, '../../../../../db/migrations');
  const migrationFiles = (await readdir(migrationsDirectory))
    .filter((fileName) => fileName.endsWith('.sql'))
    .sort();

  for (const migrationFile of migrationFiles) {
    const sql = await readFile(resolve(migrationsDirectory, migrationFile), 'utf8');
    await pool.query(sql);
  }
}

async function waitUntil(
  condition: () => Promise<boolean> | boolean,
  failureMessage: string,
  timeoutMs = SYNC_SETTLE_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(25);
  }
  throw new Error(failureMessage);
}

describe('Zones DB CRUD, Cross-Household Isolation, Frigate YAML Sync, and M4 Zone Schedule', () => {
  jest.setTimeout(CONTAINER_STARTUP_TIMEOUT_MS);

  let postgresContainer: StartedTestContainer | undefined;
  let frigateHttpStub: Server | undefined;
  let frigateStubUrl = '';
  let frigateTempDir = '';
  let frigateYamlPath = '';
  let frigateSaveStatusCode = 200;
  let frigateSaveCalls = 0;
  let frigateGetRawCalls = 0;
  let frigateUpdatedAt = 1_000;

  let app: INestApplication | undefined;
  let origin = '';
  let pool: Pool;
  let passwordHash = '';
  let testConfigService: ConfigService;

  let zonesRepository: ZonesRepository;
  let camerasRepository: CamerasRepository;
  let zoneScheduleService: ZoneScheduleService;
  let frigateConfigService: FrigateConfigService;
  let frigateSyncService: FrigateSyncService;
  let zonesService: ZonesService;
  let syncWorker: FrigateConfigSyncWorker;
  let eventsRepository: EventsRepository;
  let aiResultsService: AiResultsService;
  let zoneResultProducer: ZoneResultProducerService;
  let mqttConsumer: MqttConsumerService;

  async function request(path: string, options: HttpOptions = {}): Promise<Response> {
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
    householdOwnerId?: string,
  ): Promise<Actor> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash, full_name, role, household_owner_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [email, passwordHash, `Zones ${role}`, role, householdOwnerId ?? null],
    );
    const loginRes = await request('/api/v1/auth/login', {
      method: 'POST',
      body: { email, password: PASSWORD },
    });
    expect(loginRes.status).toBe(200);
    const payload = (await loginRes.json()) as { accessToken: string };
    return { id: rows[0].id, email, token: payload.accessToken };
  }

  async function seedCamera(
    ownerUserId: string,
    slug: string,
    timezone = 'Asia/Ho_Chi_Minh',
  ): Promise<SeededCamera> {
    const deviceRes = await pool.query<{ id: string }>(
      `INSERT INTO devices (owner_user_id, name, device_type, status)
       VALUES ($1, $2, 'EDGE_GATEWAY', 'ONLINE')
       RETURNING id`,
      [ownerUserId, `Gateway ${slug}`],
    );
    const deviceId = deviceRes.rows[0].id;

    const cameraRes = await pool.query<{ id: string }>(
      `INSERT INTO cameras (device_id, name, slug, rtsp_url, timezone, is_enabled, detection_enabled)
       VALUES ($1, $2, $3, $4, $5, true, true)
       RETURNING id`,
      [deviceId, `Camera ${slug}`, slug, `rtsp://mediamtx:8554/${slug}`, timezone],
    );
    const cameraId = cameraRes.rows[0].id;

    await pool.query(
      `INSERT INTO camera_sources (camera_id, source_type, rtsp_url, status)
       VALUES ($1, 'RTSP', $2, 'ONLINE')`,
      [cameraId, `rtsp://mediamtx:8554/${slug}`],
    );
    await pool.query(
      `INSERT INTO camera_frigate_settings (
         camera_id, detect_width, detect_height, detect_fps,
         config_version, applied_version, sync_status
       ) VALUES ($1, 1280, 720, 5, 1, 0, 'PENDING')`,
      [cameraId],
    );

    return { deviceId, cameraId, slug };
  }

  async function waitForSyncSettled(
    cameraId: string,
    expectedStatus: 'SYNCED' | 'FAILED',
  ): Promise<void> {
    await waitUntil(async () => {
      const result = await pool.query<{
        sync_status: string;
        job_status: string | null;
      }>(
        `SELECT f.sync_status, j.status AS job_status
         FROM camera_frigate_settings f
         LEFT JOIN frigate_config_sync_jobs j ON j.camera_id = f.camera_id
         WHERE f.camera_id = $1`,
        [cameraId],
      );
      const row = result.rows[0];
      if (!row) return false;
      return row.sync_status === expectedStatus && row.job_status === expectedStatus;
    }, `Frigate sync job for camera ${cameraId} did not settle to ${expectedStatus}`);
    // Allow worker drain()'s finally block to reset isRunning before the next operation.
    await delay(20);
  }

  beforeAll(async () => {
    frigateTempDir = await mkdtemp(join(tmpdir(), 'camerai-zones-frigate-'));
    frigateYamlPath = join(frigateTempDir, 'config.yml');
    await writeFile(frigateYamlPath, 'cameras: {}\n', 'utf8');

    frigateHttpStub = createServer(async (req, res) => {
      if (req.method === 'POST' && req.url?.startsWith('/api/config/save')) {
        frigateSaveCalls += 1;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        if (frigateSaveStatusCode !== 200) {
          res.writeHead(frigateSaveStatusCode, { 'Content-Type': 'text/plain' }).end('Unavailable');
          return;
        }
        const yamlContent = Buffer.concat(chunks).toString('utf8');
        await writeFile(frigateYamlPath, yamlContent, 'utf8');
        frigateUpdatedAt += 10;
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK');
        return;
      }

      if (req.url === '/api/config/raw') {
        frigateGetRawCalls += 1;
        const raw = await readFile(frigateYamlPath, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end(raw);
        return;
      }

      if (req.url === '/api/config') {
        const raw = await readFile(frigateYamlPath, 'utf8');
        const parsed = (YAML.parse(raw) as Record<string, unknown>) ?? {};
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(parsed));
        return;
      }

      if (req.url === '/api/stats') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            service: { uptime: 1, last_updated: frigateUpdatedAt + 1 },
            cameras: {},
          }),
        );
        return;
      }

      res.writeHead(404).end();
    });

    await new Promise<void>((resolveListen) => {
      frigateHttpStub?.listen(0, '127.0.0.1', resolveListen);
    });
    frigateStubUrl = `http://127.0.0.1:${(frigateHttpStub.address() as AddressInfo).port}`;

    postgresContainer = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'camerai_zones_test',
        POSTGRES_PASSWORD: 'postgres_test_password',
        POSTGRES_USER: 'postgres',
      })
      .withExposedPorts(POSTGRES_PORT)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(CONTAINER_STARTUP_TIMEOUT_MS)
      .start();

    const databaseUrl = `postgresql://postgres:postgres_test_password@${postgresContainer.getHost()}:${postgresContainer.getMappedPort(POSTGRES_PORT)}/camerai_zones_test`;

    const settings: Record<string, string> = {
      DATABASE_URL: databaseUrl,
      AUTH_PROVIDER: 'jwt',
      JWT_SECRET: randomUUID(),
      JWT_ACCESS_TTL: '3600',
      JWT_REFRESH_TTL: '7200',
      LOGIN_MAX_ATTEMPTS: '5',
      LOGIN_LOCK_MINUTES: '15',
      FRIGATE_URL: frigateStubUrl,
      FRIGATE_SYNC_TIMEOUT_MS: '2000',
      FRIGATE_SYNC_POLL_MS: '60000',
      FRIGATE_SYNC_MAX_ATTEMPTS: '1',
      FRIGATE_SYNC_RETRY_BASE_SECONDS: '1',
      MEDIAMTX_RTSP_URL: 'rtsp://mediamtx:8554',
      MEDIAMTX_PUBLISH_USERNAME: 'cam-internal',
      MEDIAMTX_PUBLISH_PASSWORD: 'test-password',
      PLAYBACK_CONTINUOUS_RECORDING_DAYS: '30',
      M3_ENABLED: 'false',
      AI_RESULT_MAX_ITEMS: '20',
      AI_RESULT_MAX_METADATA_BYTES: '16384',
      AI_RESULT_MAX_METADATA_DEPTH: '5',
      AI_RESULT_MAX_FUTURE_SECONDS: '300',
      STORAGE_PROVIDER: 'MINIO',
      STORAGE_BUCKET: 'camerai-media',
    };

    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          ignoreEnvVars: true,
          load: [() => settings],
        }),
        DatabaseModule,
        AuthModule,
        ZonesModule,
      ],
    }).compile();

    pool = moduleRef.get<Pool>(PG_POOL);
    await runMigrations(pool);

    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.use(cookieParser());
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    await app.listen(0, '127.0.0.1');
    const server = app.getHttpServer() as Server;
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    passwordHash = await hash(PASSWORD);
    testConfigService = app.get(ConfigService);

    zonesRepository = app.get(ZonesRepository);
    camerasRepository = app.get(CamerasRepository);
    zoneScheduleService = app.get(ZoneScheduleService);
    frigateConfigService = app.get(FrigateConfigService);
    frigateSyncService = app.get(FrigateSyncService);
    zonesService = app.get(ZonesService);
    syncWorker = app.get(FrigateConfigSyncWorker);

    const databaseService = new DatabaseService(pool);
    eventsRepository = new EventsRepository(pool);
    const eventMediaRepository = new EventMediaRepository(pool);
    const mediaService = new MediaService(
      testConfigService,
      eventMediaRepository,
      createMemoryStorage(),
    );
    const detectionTracker = new FrigateDetectionTrackerService(testConfigService);
    const aiResultsRepo = new AiResultsRepository(databaseService);
    aiResultsService = new AiResultsService(
      new AiResultValidator(testConfigService),
      aiResultsRepo,
      {
        dispatchAvailable: jest.fn().mockResolvedValue(undefined),
      } as unknown as AiResultOutboxService,
    );
    zoneResultProducer = new ZoneResultProducerService(aiResultsService);
    mqttConsumer = new MqttConsumerService(
      testConfigService,
      eventsRepository,
      eventMediaRepository,
      mediaService,
      detectionTracker,
      zoneResultProducer,
      undefined,
      zoneScheduleService,
    );
  });

  beforeEach(async () => {
    frigateSaveStatusCode = 200;
    frigateSaveCalls = 0;
    frigateGetRawCalls = 0;
    await writeFile(frigateYamlPath, 'cameras: {}\n', 'utf8');
    await pool.query(
      'DELETE FROM events; DELETE FROM zones; DELETE FROM cameras; DELETE FROM devices; DELETE FROM users;',
    );
  });

  afterAll(async () => {
    await app?.close();
    if (frigateHttpStub) {
      await new Promise<void>((resolveClose) => frigateHttpStub?.close(() => resolveClose()));
    }
    if (frigateTempDir) {
      await rm(frigateTempDir, { recursive: true, force: true });
    }
    await postgresContainer?.stop();
  });

  describe('Zone DB CRUD & geometry validation', () => {
    it('creates RESTRICTED and REST_AREA zones with polygon and schedule persisted in PostgreSQL, updates, and deletes cleanly', async () => {
      const ownerA = await seedActor('owner-crud@example.test', 'ADMIN');
      const camA = await seedCamera(ownerA.id, 'cam_crud_a');

      const restrictedPolygon = [
        [0.1, 0.1],
        [0.5, 0.1],
        [0.5, 0.5],
        [0.1, 0.5],
      ];
      const restPolygon = [
        [0.6, 0.6],
        [0.9, 0.6],
        [0.9, 0.9],
      ];

      const createRestrictedRes = await request(`/api/v1/cameras/${camA.cameraId}/zones`, {
        method: 'POST',
        token: ownerA.token,
        body: {
          name: 'Khu vuc bep',
          slug: 'restricted_kitchen',
          zoneType: 'RESTRICTED',
          polygon: restrictedPolygon,
          minDwellSeconds: 5,
          activeFrom: '22:00',
          activeTo: '06:00',
          isEnabled: true,
        },
      });
      expect(createRestrictedRes.status).toBe(201);
      const restrictedZone = (await createRestrictedRes.json()) as ZoneDto;
      await waitForSyncSettled(camA.cameraId, 'SYNCED');

      const createRestAreaRes = await request(`/api/v1/cameras/${camA.cameraId}/zones`, {
        method: 'POST',
        token: ownerA.token,
        body: {
          name: 'Giuong ngu',
          slug: 'rest_bedroom',
          zoneType: 'REST_AREA',
          polygon: restPolygon,
          minDwellSeconds: 2,
          activeFrom: null,
          activeTo: null,
          isEnabled: true,
        },
      });
      expect(createRestAreaRes.status).toBe(201);
      const restAreaZone = (await createRestAreaRes.json()) as ZoneDto;
      await waitForSyncSettled(camA.cameraId, 'SYNCED');

      const dbRows = await pool.query<ZoneDbRow>(
        `SELECT id, camera_id, name, slug, zone_type, polygon, min_dwell_seconds,
                active_from::text, active_to::text, is_enabled
         FROM zones
         WHERE camera_id = $1
         ORDER BY slug ASC`,
        [camA.cameraId],
      );
      expect(dbRows.rows).toHaveLength(2);
      expect(dbRows.rows[0]).toMatchObject({
        id: restAreaZone.id,
        slug: 'rest_bedroom',
        zone_type: 'REST_AREA',
        polygon: restPolygon,
        min_dwell_seconds: 2,
        active_from: null,
        active_to: null,
        is_enabled: true,
      });
      expect(dbRows.rows[1]).toMatchObject({
        id: restrictedZone.id,
        slug: 'restricted_kitchen',
        zone_type: 'RESTRICTED',
        polygon: restrictedPolygon,
        min_dwell_seconds: 5,
        active_from: '22:00:00',
        active_to: '06:00:00',
        is_enabled: true,
      });

      // Round-trip serialization via ZonesService & CamerasRepository
      const listed = await zonesService.list(camA.cameraId);
      expect(listed.data).toHaveLength(2);
      expect(listed.data.find((z) => z.id === restrictedZone.id)).toMatchObject({
        name: 'Khu vuc bep',
        slug: 'restricted_kitchen',
        zoneType: 'RESTRICTED',
        polygon: restrictedPolygon,
        minDwellSeconds: 5,
        activeFrom: '22:00',
        activeTo: '06:00',
        isEnabled: true,
      });
      const camZones = await camerasRepository.findZonesByCameraId(camA.cameraId);
      expect(camZones).toHaveLength(2);

      // Update polygon, enabled flag, and schedule
      const updatedPolygon = [
        [0.15, 0.15],
        [0.55, 0.15],
        [0.55, 0.55],
        [0.15, 0.55],
      ];
      const patchRes = await request(`/api/v1/zones/${restrictedZone.id}`, {
        method: 'PATCH',
        token: ownerA.token,
        body: {
          polygon: updatedPolygon,
          activeFrom: '21:30',
          activeTo: '05:30',
          isEnabled: false,
          minDwellSeconds: 8,
        },
      });
      expect(patchRes.status).toBe(200);
      const patchedZone = (await patchRes.json()) as ZoneDto;
      await waitForSyncSettled(camA.cameraId, 'SYNCED');

      expect(patchedZone).toMatchObject({
        id: restrictedZone.id,
        polygon: updatedPolygon,
        activeFrom: '21:30',
        activeTo: '05:30',
        isEnabled: false,
        minDwellSeconds: 8,
      });

      const updatedRow = await zonesRepository.findById(restrictedZone.id);
      expect(updatedRow).toMatchObject({
        polygon: updatedPolygon,
        active_from: '21:30:00',
        active_to: '05:30:00',
        is_enabled: false,
        min_dwell_seconds: 8,
      });

      // Delete cleanly
      const deleteRes = await request(`/api/v1/zones/${restAreaZone.id}`, {
        method: 'DELETE',
        token: ownerA.token,
      });
      expect(deleteRes.status).toBe(204);
      await waitForSyncSettled(camA.cameraId, 'SYNCED');

      expect(await zonesRepository.findById(restAreaZone.id)).toBeNull();
      expect(await zonesRepository.listByCameraId(camA.cameraId)).toHaveLength(1);
    });

    it('rejects invalid polygons (<3 vertices, out-of-bounds, self-intersecting) and invalid schedules without mutating DB', async () => {
      const ownerA = await seedActor('owner-geom@example.test', 'ADMIN');
      const camA = await seedCamera(ownerA.id, 'cam_geom_a');
      const constraint = new ZonePolygonConstraint();

      const validPolygon = [
        [0.1, 0.1],
        [0.8, 0.1],
        [0.8, 0.8],
      ];
      const existing = await zonesService.create(camA.cameraId, {
        name: 'Vung hop le',
        slug: 'valid_zone',
        zoneType: 'RESTRICTED',
        polygon: validPolygon,
      });
      await waitForSyncSettled(camA.cameraId, 'SYNCED');

      const invalidPolygons: Array<{ label: string; polygon: number[][] }> = [
        {
          label: 'fewer than 3 vertices',
          polygon: [
            [0.1, 0.1],
            [0.9, 0.9],
          ],
        },
        {
          label: 'out-of-bounds (> 1)',
          polygon: [
            [0.1, 0.1],
            [1.2, 0.1],
            [0.5, 0.8],
          ],
        },
        {
          label: 'out-of-bounds (< 0)',
          polygon: [
            [-0.05, 0.1],
            [0.8, 0.1],
            [0.5, 0.8],
          ],
        },
        {
          label: 'self-intersecting bowtie',
          polygon: [
            [0.1, 0.1],
            [0.9, 0.9],
            [0.1, 0.9],
            [0.9, 0.1],
          ],
        },
      ];

      for (const candidate of invalidPolygons) {
        expect(getZonePolygonError(candidate.polygon)).not.toBeNull();
        expect(constraint.validate(candidate.polygon)).toBe(false);

        const postRes = await request(`/api/v1/cameras/${camA.cameraId}/zones`, {
          method: 'POST',
          token: ownerA.token,
          body: {
            name: `Invalid ${candidate.label}`,
            slug: 'invalid_zone_attempt',
            zoneType: 'RESTRICTED',
            polygon: candidate.polygon,
          },
        });
        expect(postRes.status).toBe(400);

        const patchRes = await request(`/api/v1/zones/${existing.id}`, {
          method: 'PATCH',
          token: ownerA.token,
          body: { polygon: candidate.polygon },
        });
        expect(patchRes.status).toBe(400);
      }

      // Direct PostgreSQL CHECK constraint also rejects <3 vertices at DB boundary
      await expect(
        pool.query(
          `INSERT INTO zones (camera_id, name, slug, zone_type, polygon)
           VALUES ($1, 'DB Check', 'db_check_lt3', 'RESTRICTED', $2::jsonb)`,
          [
            camA.cameraId,
            JSON.stringify([
              [0.1, 0.1],
              [0.5, 0.5],
            ]),
          ],
        ),
      ).rejects.toMatchObject({ code: '23514' });

      // Invalid schedule rejected by ZoneScheduleService without mutating DB
      await expect(
        zonesService.create(camA.cameraId, {
          name: 'Bad schedule',
          slug: 'bad_sched',
          zoneType: 'RESTRICTED',
          polygon: validPolygon,
          activeFrom: '22:00',
          activeTo: '22:00',
        }),
      ).rejects.toThrow();

      // Verify DB rows remained untouched
      const persisted = await zonesRepository.listByCameraId(camA.cameraId);
      expect(persisted).toHaveLength(1);
      expect(persisted[0]).toMatchObject({
        id: existing.id,
        name: 'Vung hop le',
        polygon: validPolygon,
      });
    });
  });

  describe('Cross-household isolation', () => {
    it('blocks Owner B from listing, creating, updating, or deleting Owner A zones while leaving Owner A DB rows unchanged', async () => {
      const ownerA = await seedActor('owner-a@example.test', 'ADMIN');
      const ownerB = await seedActor('owner-b@example.test', 'ADMIN');
      const viewerA = await seedActor('viewer-a@example.test', 'VIEWER', ownerA.id);

      const camA = await seedCamera(ownerA.id, 'cam_house_a');
      await seedCamera(ownerB.id, 'cam_house_b');

      const originalPolygon = [
        [0.2, 0.2],
        [0.8, 0.2],
        [0.8, 0.8],
        [0.2, 0.8],
      ];
      const zoneARes = await request(`/api/v1/cameras/${camA.cameraId}/zones`, {
        method: 'POST',
        token: ownerA.token,
        body: {
          name: 'Ban cong A',
          slug: 'balcony_a',
          zoneType: 'RESTRICTED',
          polygon: originalPolygon,
          minDwellSeconds: 4,
          activeFrom: '22:00',
          activeTo: '06:00',
        },
      });
      expect(zoneARes.status).toBe(201);
      const zoneA = (await zoneARes.json()) as ZoneDto;
      await waitForSyncSettled(camA.cameraId, 'SYNCED');

      // DB-level access predicate verification via CamerasRepository
      expect(await camerasRepository.checkCameraAccess(ownerA.id, camA.cameraId)).toBe('ALLOWED');
      expect(await camerasRepository.checkCameraAccess(ownerB.id, camA.cameraId)).toBe('FORBIDDEN');
      expect(await camerasRepository.checkCameraAccess(viewerA.id, camA.cameraId)).toBe(
        'FORBIDDEN',
      );

      const ownerBCameras = await camerasRepository.findAll({ ownerUserId: ownerB.id });
      expect(ownerBCameras.map((cam) => cam.id)).not.toContain(camA.cameraId);

      // Owner B attempts to list, create, update, delete Owner A's camera/zone
      const listAttempt = await request(`/api/v1/cameras/${camA.cameraId}/zones`, {
        method: 'GET',
        token: ownerB.token,
      });
      expect(listAttempt.status).toBe(403);

      const createAttempt = await request(`/api/v1/cameras/${camA.cameraId}/zones`, {
        method: 'POST',
        token: ownerB.token,
        body: {
          name: 'Intrusion B',
          slug: 'intrusion_b',
          zoneType: 'RESTRICTED',
          polygon: originalPolygon,
        },
      });
      expect(createAttempt.status).toBe(403);

      const updateAttempt = await request(`/api/v1/zones/${zoneA.id}`, {
        method: 'PATCH',
        token: ownerB.token,
        body: { name: 'Hijacked', isEnabled: false },
      });
      expect(updateAttempt.status).toBe(403);

      const deleteAttempt = await request(`/api/v1/zones/${zoneA.id}`, {
        method: 'DELETE',
        token: ownerB.token,
      });
      expect(deleteAttempt.status).toBe(403);

      // Viewer in Household A without camera grant is also blocked
      const viewerListAttempt = await request(`/api/v1/cameras/${camA.cameraId}/zones`, {
        method: 'GET',
        token: viewerA.token,
      });
      expect(viewerListAttempt.status).toBe(403);

      // Owner A's DB rows stay completely unchanged
      const zonesAfter = await zonesRepository.listByCameraId(camA.cameraId);
      expect(zonesAfter).toHaveLength(1);
      expect(zonesAfter[0]).toMatchObject({
        id: zoneA.id,
        name: 'Ban cong A',
        slug: 'balcony_a',
        polygon: originalPolygon,
        is_enabled: true,
        min_dwell_seconds: 4,
      });
    });
  });

  describe('Frigate YAML generation & sync retry on PostgreSQL 16', () => {
    it('generates YAML with camera slug & zone coordinates, transitions PENDING -> SYNCED, and deduplicates identical reloads', async () => {
      const owner = await seedActor('owner-sync@example.test', 'ADMIN');
      const cam = await seedCamera(owner.id, 'cam_sync_living');

      const restrictedPoly = [
        [0.1, 0.1],
        [0.9, 0.1],
        [0.9, 0.9],
        [0.1, 0.9],
      ];
      const restPoly = [
        [0.2, 0.2],
        [0.4, 0.2],
        [0.4, 0.4],
      ];

      await zonesRepository.create(cam.cameraId, {
        name: 'Bep cam',
        slug: 'restricted_stove',
        zoneType: 'RESTRICTED',
        polygon: restrictedPoly,
        minDwellSeconds: 5,
        activeFrom: '22:00',
        activeTo: '06:00',
        isEnabled: true,
      });
      await zonesRepository.create(cam.cameraId, {
        name: 'Sofa',
        slug: 'rest_sofa',
        zoneType: 'REST_AREA',
        polygon: restPoly,
        minDwellSeconds: 2,
        activeFrom: null,
        activeTo: null,
        isEnabled: true,
      });
      await zonesRepository.create(cam.cameraId, {
        name: 'Tat tam thoi',
        slug: 'disabled_corner',
        zoneType: 'RESTRICTED',
        polygon: restPoly,
        minDwellSeconds: 2,
        activeFrom: null,
        activeTo: null,
        isEnabled: false,
      });

      const pendingSettings = await pool.query<FrigateSettingsRow>(
        `SELECT config_version, applied_version, sync_status, sync_error_code, sync_error_message, managed_zone_slugs
         FROM camera_frigate_settings WHERE camera_id = $1`,
        [cam.cameraId],
      );
      expect(pendingSettings.rows[0]).toMatchObject({
        config_version: 4,
        applied_version: 0,
        sync_status: 'PENDING',
      });

      // Verify FrigateConfigService directly generates expected YAML
      const camAggregate = await camerasRepository.findById(cam.cameraId);
      const dbZones = await camerasRepository.findZonesByCameraId(cam.cameraId);
      if (!camAggregate) throw new Error('Missing seeded camera');
      const previewYaml = frigateConfigService.generateUpdatedConfig('cameras: {}\n', {
        camera: camAggregate,
        settings: await camerasRepository.findFrigateSettingsByCameraId(cam.cameraId),
        zones: dbZones,
      });
      const parsedPreview = YAML.parse(previewYaml) as ParsedFrigateYaml;
      expect(parsedPreview.cameras?.[cam.slug]?.zones).toEqual({
        restricted_stove: {
          coordinates: '0.1,0.1,0.9,0.1,0.9,0.9,0.1,0.9',
          objects: ['person'],
          loitering_time: 5,
        },
        rest_sofa: {
          coordinates: '0.2,0.2,0.4,0.2,0.4,0.4',
          objects: ['person'],
        },
      });

      // Trigger real FrigateConfigSyncWorker -> FrigateSyncService -> FrigateClientService -> YAML on os.tmpdir()
      syncWorker.enqueue(cam.cameraId);
      await waitForSyncSettled(cam.cameraId, 'SYNCED');

      expect(frigateSaveCalls).toBe(1);
      const writtenYaml = await readFile(frigateYamlPath, 'utf8');
      const parsedWritten = YAML.parse(writtenYaml) as ParsedFrigateYaml;
      expect(parsedWritten.cameras?.[cam.slug]?.enabled).toBe(true);
      expect(parsedWritten.cameras?.[cam.slug]?.zones?.restricted_stove).toEqual({
        coordinates: '0.1,0.1,0.9,0.1,0.9,0.9,0.1,0.9',
        objects: ['person'],
        loitering_time: 5,
      });
      expect(parsedWritten.cameras?.[cam.slug]?.zones?.rest_sofa).toEqual({
        coordinates: '0.2,0.2,0.4,0.2,0.4,0.4',
        objects: ['person'],
      });
      expect(parsedWritten.cameras?.[cam.slug]?.zones?.disabled_corner).toBeUndefined();

      const syncedSettings = await pool.query<FrigateSettingsRow>(
        `SELECT config_version, applied_version, sync_status, sync_error_code, sync_error_message, managed_zone_slugs
         FROM camera_frigate_settings WHERE camera_id = $1`,
        [cam.cameraId],
      );
      expect(syncedSettings.rows[0]).toMatchObject({
        config_version: 4,
        applied_version: 4,
        sync_status: 'SYNCED',
        sync_error_code: null,
        sync_error_message: null,
      });
      expect([...syncedSettings.rows[0].managed_zone_slugs].sort()).toEqual([
        'disabled_corner',
        'rest_sofa',
        'restricted_stove',
      ]);

      // Re-sync with identical configuration: hasSameConfig deduplicates and skips saveConfig reload
      const secondResult = await frigateSyncService.syncCamera(cam.cameraId, 4);
      expect(secondResult).toMatchObject({
        success: true,
        cameraId: cam.cameraId,
        configVersion: 4,
        syncStatus: 'SYNCED',
      });
      expect(frigateGetRawCalls).toBeGreaterThanOrEqual(2);
      expect(frigateSaveCalls).toBe(1);
    });

    it('records FAILED status and error message on HTTP 503 while preserving zones, then recovers to SYNCED on retry', async () => {
      const owner = await seedActor('owner-retry@example.test', 'ADMIN');
      const cam = await seedCamera(owner.id, 'cam_sync_retry');

      const initial = await zonesRepository.create(cam.cameraId, {
        name: 'Cua sau',
        slug: 'restricted_back_door',
        zoneType: 'RESTRICTED',
        polygon: [
          [0.1, 0.1],
          [0.7, 0.1],
          [0.7, 0.7],
        ],
        minDwellSeconds: 3,
        activeFrom: '22:00',
        activeTo: '06:00',
        isEnabled: true,
      });

      // First sync succeeds
      syncWorker.enqueue(cam.cameraId);
      await waitForSyncSettled(cam.cameraId, 'SYNCED');
      expect(frigateSaveCalls).toBe(1);

      // Update zone polygon while Frigate HTTP reload returns 503
      const updatedPolygon = [
        [0.2, 0.2],
        [0.85, 0.2],
        [0.85, 0.85],
        [0.2, 0.85],
      ];
      await zonesRepository.update(initial.zone.id, {
        name: 'Cua sau cap nhat',
        zoneType: 'RESTRICTED',
        polygon: updatedPolygon,
        minDwellSeconds: 6,
        activeFrom: '22:00',
        activeTo: '06:00',
        isEnabled: true,
      });

      frigateSaveStatusCode = 503;
      syncWorker.enqueue(cam.cameraId);
      await waitForSyncSettled(cam.cameraId, 'FAILED');

      const failedSettings = await pool.query<FrigateSettingsRow>(
        `SELECT config_version, applied_version, sync_status, sync_error_code, sync_error_message, managed_zone_slugs
         FROM camera_frigate_settings WHERE camera_id = $1`,
        [cam.cameraId],
      );
      expect(failedSettings.rows[0]).toMatchObject({
        config_version: 3,
        applied_version: 2,
        sync_status: 'FAILED',
        sync_error_code: 'FRIGATE_SYNC_FAILED',
      });
      expect(failedSettings.rows[0].sync_error_message).toContain('503');

      const failedJob = await pool.query<FrigateSyncJobDbRow>(
        `SELECT camera_id, target_version, status, attempt_count, last_error_code, last_error_message
         FROM frigate_config_sync_jobs WHERE camera_id = $1`,
        [cam.cameraId],
      );
      expect(failedJob.rows[0]).toMatchObject({
        camera_id: cam.cameraId,
        target_version: 3,
        status: 'FAILED',
        attempt_count: 1,
        last_error_code: 'FRIGATE_SYNC_FAILED',
      });
      expect(failedJob.rows[0].last_error_message).toContain('503');

      // Stored zone row in PostgreSQL remains intact despite sync failure
      const storedZone = await zonesRepository.findById(initial.zone.id);
      expect(storedZone).toMatchObject({
        id: initial.zone.id,
        name: 'Cua sau cap nhat',
        polygon: updatedPolygon,
        min_dwell_seconds: 6,
      });

      // Frigate recovers to 200 OK -> retrySync + worker enqueue updates back to SYNCED
      frigateSaveStatusCode = 200;
      const retriedVersion = await zonesRepository.retrySync(cam.cameraId);
      expect(retriedVersion).toBe(3);

      syncWorker.enqueue(cam.cameraId);
      await waitForSyncSettled(cam.cameraId, 'SYNCED');

      const recoveredSettings = await pool.query<FrigateSettingsRow>(
        `SELECT config_version, applied_version, sync_status, sync_error_code, sync_error_message, managed_zone_slugs
         FROM camera_frigate_settings WHERE camera_id = $1`,
        [cam.cameraId],
      );
      expect(recoveredSettings.rows[0]).toMatchObject({
        config_version: 3,
        applied_version: 3,
        sync_status: 'SYNCED',
        sync_error_code: null,
        sync_error_message: null,
      });

      const recoveredJob = await pool.query<FrigateSyncJobDbRow>(
        `SELECT camera_id, target_version, status, attempt_count, last_error_code, last_error_message
         FROM frigate_config_sync_jobs WHERE camera_id = $1`,
        [cam.cameraId],
      );
      expect(recoveredJob.rows[0]).toMatchObject({
        target_version: 3,
        status: 'SYNCED',
        last_error_code: null,
        last_error_message: null,
      });

      const yamlAfterRetry = YAML.parse(
        await readFile(frigateYamlPath, 'utf8'),
      ) as ParsedFrigateYaml;
      expect(yamlAfterRetry.cameras?.[cam.slug]?.zones?.restricted_back_door).toEqual({
        coordinates: '0.2,0.2,0.85,0.2,0.85,0.85,0.2,0.85',
        objects: ['person'],
        loitering_time: 6,
      });
    });
  });

  describe('ZoneScheduleService & ZoneResultProducerService against real DB zones', () => {
    it('evaluates overnight 22:00-06:00 boundary in Asia/Ho_Chi_Minh and produces M4 receipts only for active RESTRICTED zones', async () => {
      // Pure schedule boundary assertions in Asia/Ho_Chi_Minh (UTC+7)
      const overnight = { activeFrom: '22:00', activeTo: '06:00' };
      expect(
        zoneScheduleService.isActive(
          overnight,
          new Date('2026-01-15T14:59:00.000Z'),
          'Asia/Ho_Chi_Minh',
        ),
      ).toBe(false); // 21:59 ICT
      expect(
        zoneScheduleService.isActive(
          overnight,
          new Date('2026-01-15T15:00:00.000Z'),
          'Asia/Ho_Chi_Minh',
        ),
      ).toBe(true); // 22:00 ICT (inclusive start)
      expect(
        zoneScheduleService.isActive(
          overnight,
          new Date('2026-01-15T19:30:00.000Z'),
          'Asia/Ho_Chi_Minh',
        ),
      ).toBe(true); // 02:30 ICT (past midnight)
      expect(
        zoneScheduleService.isActive(
          overnight,
          new Date('2026-01-15T22:59:00.000Z'),
          'Asia/Ho_Chi_Minh',
        ),
      ).toBe(true); // 05:59 ICT
      expect(
        zoneScheduleService.isActive(
          overnight,
          new Date('2026-01-15T23:00:00.000Z'),
          'Asia/Ho_Chi_Minh',
        ),
      ).toBe(false); // 06:00 ICT (exclusive end)

      const owner = await seedActor('owner-schedule@example.test', 'ADMIN');
      const cam = await seedCamera(owner.id, 'cam_m4_schedule', 'Asia/Ho_Chi_Minh');

      const restricted = await zonesRepository.create(cam.cameraId, {
        name: 'Cua chinh ban dem',
        slug: 'restricted_night_door',
        zoneType: 'RESTRICTED',
        polygon: [
          [0.1, 0.1],
          [0.6, 0.1],
          [0.6, 0.6],
        ],
        minDwellSeconds: 2,
        activeFrom: '22:00',
        activeTo: '06:00',
        isEnabled: true,
      });
      await zonesRepository.create(cam.cameraId, {
        name: 'Giuong nghi',
        slug: 'rest_bed',
        zoneType: 'REST_AREA',
        polygon: [
          [0.65, 0.65],
          [0.95, 0.65],
          [0.95, 0.95],
        ],
        minDwellSeconds: 2,
        activeFrom: null,
        activeTo: null,
        isEnabled: true,
      });

      // Before sync completes, ZoneResultProducerService blocks M4 receipt submission
      const unsyncedCam = await eventsRepository.findCameraBySlug(cam.slug);
      if (!unsyncedCam) throw new Error('Expected seeded camera');
      expect(unsyncedCam.zone_config_applied).toBe(false);
      await expect(
        zoneResultProducer.submit(
          {
            id: randomUUID(),
            camera_id: cam.cameraId,
            zone_id: restricted.zone.id,
            event_type: 'RESTRICTED_ZONE',
            status: 'DETECTED',
            priority: 'P1',
            source: 'FRIGATE',
            track_id: 'unsynced-track',
            dedup_key: `frigate:${cam.slug}:unsynced-track`,
            confidence: null,
            ai_results: [],
            correlation_id: randomUUID(),
            detected_at: new Date('2026-01-15T15:00:00.000Z'),
            created_at: new Date(),
            updated_at: new Date(),
          },
          {
            id: 'unsynced-track',
            camera: cam.slug,
            frame_time: new Date('2026-01-15T15:00:03.000Z').getTime() / 1_000,
            label: 'person',
            score: 0.88,
            current_zones: ['restricted_night_door'],
          },
          {
            camera: unsyncedCam,
            zones: [
              {
                id: restricted.zone.id,
                camera_id: cam.cameraId,
                name: restricted.zone.name,
                slug: restricted.zone.slug,
                zone_type: restricted.zone.zone_type,
                min_dwell_seconds: restricted.zone.min_dwell_seconds,
                active_from: restricted.zone.active_from,
                active_to: restricted.zone.active_to,
              },
            ],
          },
        ),
      ).rejects.toThrow('Chưa xác minh version cấu hình Frigate để gửi receipt M4.');

      // Sync camera to Frigate so zone_config_applied = true in DB
      syncWorker.enqueue(cam.cameraId);
      await waitForSyncSettled(cam.cameraId, 'SYNCED');

      // 1. Inside overnight schedule (22:00 ICT = 15:00Z): triggers RESTRICTED_ZONE + M4 receipt
      const inScheduleStart = new Date('2026-01-15T15:00:00.000Z').getTime() / 1_000;
      await mqttConsumer.handleMessage(
        'frigate/events',
        Buffer.from(
          JSON.stringify({
            type: 'new',
            after: {
              id: 'track-in-schedule',
              camera: cam.slug,
              label: 'person',
              score: 0.88,
              start_time: inScheduleStart,
              frame_time: inScheduleStart + 3,
              current_zones: ['restricted_night_door'],
              has_snapshot: false,
              has_clip: false,
            },
          }),
        ),
      );

      const inScheduleEvent = await pool.query<{
        id: string;
        event_type: string;
        priority: string;
        zone_id: string | null;
        ai_label: string | null;
        confidence: string | null;
        ai_results: Array<{ module: string; metadata: Record<string, unknown> }>;
      }>(
        `SELECT id, event_type, priority, zone_id, ai_label, confidence, ai_results
         FROM events WHERE track_id = 'track-in-schedule'`,
      );
      expect(inScheduleEvent.rows[0]).toMatchObject({
        event_type: 'RESTRICTED_ZONE',
        priority: 'P1',
        zone_id: restricted.zone.id,
        ai_label: 'RESTRICTED_ZONE',
      });
      expect(Number(inScheduleEvent.rows[0].confidence)).toBe(0.88);
      expect(inScheduleEvent.rows[0].ai_results).toHaveLength(1);
      expect(inScheduleEvent.rows[0].ai_results[0]).toMatchObject({
        module: 'M4_ZONE',
        metadata: {
          zoneId: restricted.zone.id,
          scheduleActive: true,
          zoneConfigVersion: 3,
        },
      });

      const inScheduleReceipt = await pool.query<{ module: string; status: string }>(
        `SELECT module, status FROM event_ai_result_receipts WHERE event_id = $1`,
        [inScheduleEvent.rows[0].id],
      );
      expect(inScheduleReceipt.rows).toEqual([{ module: 'M4_ZONE', status: 'PROCESSED' }]);

      // 2. Outside overnight schedule (06:00 ICT = 23:00Z): stays PERSON_DETECTED, no M4 receipt
      const outScheduleStart = new Date('2026-01-15T23:00:00.000Z').getTime() / 1_000;
      await mqttConsumer.handleMessage(
        'frigate/events',
        Buffer.from(
          JSON.stringify({
            type: 'new',
            after: {
              id: 'track-out-schedule',
              camera: cam.slug,
              label: 'person',
              score: 0.85,
              start_time: outScheduleStart,
              frame_time: outScheduleStart + 3,
              current_zones: ['restricted_night_door'],
              has_snapshot: false,
              has_clip: false,
            },
          }),
        ),
      );

      const outScheduleEvent = await pool.query<{
        id: string;
        event_type: string;
        priority: string;
        zone_id: string | null;
        ai_results: unknown[];
      }>(
        `SELECT id, event_type, priority, zone_id, ai_results
         FROM events WHERE track_id = 'track-out-schedule'`,
      );
      expect(outScheduleEvent.rows[0]).toMatchObject({
        event_type: 'PERSON_DETECTED',
        priority: 'P3',
        zone_id: null,
        ai_results: [],
      });
      const outReceiptCount = await pool.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM event_ai_result_receipts WHERE event_id = $1`,
        [outScheduleEvent.rows[0].id],
      );
      expect(outReceiptCount.rows[0].count).toBe(0);

      // 3. REST_AREA zone during active hours: never triggers RESTRICTED_ZONE or M4 receipt
      const restAreaStart = new Date('2026-01-15T15:30:00.000Z').getTime() / 1_000;
      await mqttConsumer.handleMessage(
        'frigate/events',
        Buffer.from(
          JSON.stringify({
            type: 'new',
            after: {
              id: 'track-rest-area',
              camera: cam.slug,
              label: 'person',
              score: 0.91,
              start_time: restAreaStart,
              frame_time: restAreaStart + 3,
              current_zones: ['rest_bed'],
              has_snapshot: false,
              has_clip: false,
            },
          }),
        ),
      );

      const restAreaEvent = await pool.query<{
        id: string;
        event_type: string;
        priority: string;
        zone_id: string | null;
        ai_results: unknown[];
      }>(
        `SELECT id, event_type, priority, zone_id, ai_results
         FROM events WHERE track_id = 'track-rest-area'`,
      );
      expect(restAreaEvent.rows[0]).toMatchObject({
        event_type: 'PERSON_DETECTED',
        priority: 'P3',
        zone_id: null,
        ai_results: [],
      });
      const restReceiptCount = await pool.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM event_ai_result_receipts WHERE event_id = $1`,
        [restAreaEvent.rows[0].id],
      );
      expect(restReceiptCount.rows[0].count).toBe(0);
    });
  });
});
