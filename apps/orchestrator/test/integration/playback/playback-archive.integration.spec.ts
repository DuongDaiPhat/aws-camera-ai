import { readdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { DatabaseService } from '../../../src/database/database.service';
import { FrigateRecordingAdapter } from '../../../src/playback/frigate-recording.adapter';
import type { PlaybackBox } from '../../../src/playback/playback-frame.codec';
import { PlaybackFramesRepository } from '../../../src/playback/playback-frames.repository';
import { PlaybackFramesService } from '../../../src/playback/playback-frames.service';
import { PlaybackMetadataService } from '../../../src/playback/playback-metadata.service';
import { PlaybackRepository } from '../../../src/playback/playback.repository';
import { PlaybackService } from '../../../src/playback/playback.service';
import { recordingDayBounds } from '../../../src/playback/playback-time';
import type { PlaybackActor } from '../../../src/playback/playback.types';

const POSTGRES_PORT = 5432;
const CONTAINER_STARTUP_TIMEOUT_MS = 120_000;
const DAY_MS = 86_400_000;
const VN_TIMEZONE = 'Asia/Ho_Chi_Minh';

interface IdRow {
  id: string;
}

interface FrigateStubRecording {
  start_time: number;
  end_time: number;
  motion: number;
}

interface FrigateStubState {
  cameraFps: Record<string, number>;
  recordings: Record<string, FrigateStubRecording[]>;
  clipBytes: Buffer;
  requests: string[];
}

interface CameraFixture {
  id: string;
  slug: string;
  name: string;
}

interface SeededHouseholds {
  ownerA: PlaybackActor;
  caregiverA: PlaybackActor;
  viewerAGrantedA1: PlaybackActor;
  viewerALiveOnly: PlaybackActor;
  ownerB: PlaybackActor;
  cameraA1: CameraFixture;
  cameraA2: CameraFixture;
  cameraB1: CameraFixture;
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

async function insertUser(
  pool: Pool,
  email: string,
  fullName: string,
  role: 'ADMIN' | 'CAREGIVER' | 'VIEWER',
  householdOwnerId: string | null = null,
): Promise<PlaybackActor> {
  const result = await pool.query<IdRow>(
    `INSERT INTO users (email, password_hash, full_name, role, household_owner_id)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [email, 'test-only-password-hash', fullName, role, householdOwnerId],
  );
  return { sub: result.rows[0].id, email, role };
}

async function insertCamera(
  pool: Pool,
  deviceId: string,
  name: string,
  slug: string,
  retentionDays: number,
): Promise<CameraFixture> {
  const result = await pool.query<IdRow>(
    `INSERT INTO cameras (device_id, name, slug, rtsp_url, detect_width, detect_height, timezone, retention_days)
     VALUES ($1, $2, $3, $4, 1280, 720, $5, $6)
     RETURNING id`,
    [deviceId, name, slug, `rtsp://127.0.0.1:8554/${slug}`, VN_TIMEZONE, retentionDays],
  );
  return { id: result.rows[0].id, slug, name };
}

async function seedHouseholds(pool: Pool): Promise<SeededHouseholds> {
  const ownerA = await insertUser(pool, 'owner-a@household.test', 'Owner A', 'ADMIN');
  const caregiverA = await insertUser(
    pool,
    'caregiver-a@household.test',
    'Caregiver A',
    'CAREGIVER',
    ownerA.sub,
  );
  const viewerAGrantedA1 = await insertUser(
    pool,
    'viewer-a@household.test',
    'Viewer A',
    'VIEWER',
    ownerA.sub,
  );
  const viewerALiveOnly = await insertUser(
    pool,
    'viewer-live-only@household.test',
    'Viewer Live Only',
    'VIEWER',
    ownerA.sub,
  );
  const ownerB = await insertUser(pool, 'owner-b@household.test', 'Owner B', 'ADMIN');

  const deviceAResult = await pool.query<IdRow>(
    `INSERT INTO devices (owner_user_id, name, device_type, status)
     VALUES ($1, 'Edge Gateway A', 'EDGE_GATEWAY', 'ONLINE')
     RETURNING id`,
    [ownerA.sub],
  );
  const deviceBResult = await pool.query<IdRow>(
    `INSERT INTO devices (owner_user_id, name, device_type, status)
     VALUES ($1, 'Edge Gateway B', 'EDGE_GATEWAY', 'ONLINE')
     RETURNING id`,
    [ownerB.sub],
  );

  const cameraA1 = await insertCamera(
    pool,
    deviceAResult.rows[0].id,
    'Phong khach A1',
    'cam_a1_living',
    7,
  );
  const cameraA2 = await insertCamera(
    pool,
    deviceAResult.rows[0].id,
    'San vuon A2',
    'cam_a2_garden',
    14,
  );
  const cameraB1 = await insertCamera(
    pool,
    deviceBResult.rows[0].id,
    'Phong khach B1',
    'cam_b1_living',
    7,
  );

  // Camera A1 overrides geometry via camera_frigate_settings (1920x1080) to verify COALESCE join.
  await pool.query(
    `INSERT INTO camera_frigate_settings (
       camera_id, detect_width, detect_height, detect_fps, recording_enabled, sync_status
     ) VALUES ($1, 1920, 1080, 5, TRUE, 'PENDING')`,
    [cameraA1.id],
  );
  await pool.query(
    `INSERT INTO camera_frigate_settings (
       camera_id, detect_width, detect_height, detect_fps, recording_enabled, sync_status
     ) VALUES ($1, 1280, 720, 5, TRUE, 'PENDING')`,
    [cameraB1.id],
  );

  await pool.query(
    `INSERT INTO camera_access_grants (user_id, camera_id, can_live, can_playback)
     VALUES ($1, $2, TRUE, TRUE), ($1, $3, TRUE, FALSE), ($4, $2, TRUE, FALSE)`,
    [viewerAGrantedA1.sub, cameraA1.id, cameraA2.id, viewerALiveOnly.sub],
  );

  return {
    ownerA,
    caregiverA,
    viewerAGrantedA1,
    viewerALiveOnly,
    ownerB,
    cameraA1,
    cameraA2,
    cameraB1,
  };
}

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 4000,
  stepMs = 25,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolveWait) => setTimeout(resolveWait, stepMs));
  }
  throw new Error(`Condition not satisfied within ${timeoutMs}ms`);
}

function createFrigateStubServer(state: FrigateStubState): Server {
  return createServer((request, response) => {
    const rawUrl = request.url ?? '/';
    state.requests.push(rawUrl);
    const parsed = new URL(rawUrl, 'http://127.0.0.1');

    if (parsed.pathname === '/api/stats') {
      const cameras: Record<string, { camera_fps: number }> = {};
      for (const [slug, fps] of Object.entries(state.cameraFps)) {
        cameras[slug] = { camera_fps: fps };
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ cameras }));
      return;
    }

    const recordingsMatch = /^\/api\/([^/]+)\/recordings$/.exec(parsed.pathname);
    if (recordingsMatch) {
      const slug = decodeURIComponent(recordingsMatch[1]);
      const after = Number(parsed.searchParams.get('after') ?? '0');
      const before = Number(parsed.searchParams.get('before') ?? String(Number.MAX_SAFE_INTEGER));
      const rows = (state.recordings[slug] ?? []).filter(
        (item) => item.end_time > after && item.start_time < before,
      );
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(rows));
      return;
    }

    const clipMatch = /^\/api\/([^/]+)\/start\/([^/]+)\/end\/([^/]+)\/clip\.mp4$/.exec(
      parsed.pathname,
    );
    if (clipMatch) {
      response.writeHead(200, {
        'content-type': 'video/mp4',
        'content-length': String(state.clipBytes.byteLength),
      });
      response.end(state.clipBytes);
      return;
    }

    response.writeHead(404).end();
  });
}

describe('Playback archive PostgreSQL integration', () => {
  jest.setTimeout(CONTAINER_STARTUP_TIMEOUT_MS);

  let postgresContainer: StartedTestContainer | undefined;
  let pool: Pool;
  let db: DatabaseService;
  let frigateServer: Server | undefined;
  let frigateUrl: string;
  let configService: ConfigService;
  let households: SeededHouseholds;
  let playbackRepository: PlaybackRepository;
  let playbackFramesRepository: PlaybackFramesRepository;
  let frigateAdapter: FrigateRecordingAdapter;
  let playbackService: PlaybackService;
  let playbackMetadataService: PlaybackMetadataService;

  const frigateState: FrigateStubState = {
    cameraFps: {},
    recordings: {},
    clipBytes: Buffer.from('ftypmp42-stub-archive-clip'),
    requests: [],
  };

  beforeAll(async () => {
    postgresContainer = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'camerai_playback_test',
        POSTGRES_PASSWORD: 'postgres',
        POSTGRES_USER: 'postgres',
      })
      .withExposedPorts(POSTGRES_PORT)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();

    pool = new Pool({
      database: 'camerai_playback_test',
      host: postgresContainer.getHost(),
      password: 'postgres',
      port: postgresContainer.getMappedPort(POSTGRES_PORT),
      user: 'postgres',
    });

    await runMigrations(pool);
    households = await seedHouseholds(pool);

    frigateServer = createFrigateStubServer(frigateState);
    await new Promise<void>((resolveListen) => {
      frigateServer?.listen(0, '127.0.0.1', () => resolveListen());
    });
    const address = frigateServer.address() as AddressInfo;
    frigateUrl = `http://127.0.0.1:${address.port}`;

    configService = new ConfigService({
      FRIGATE_URL: frigateUrl,
      PLAYBACK_MAX_CAMERAS: 1000,
      PLAYBACK_MAX_CLIP_SECONDS: 120,
      PLAYBACK_METADATA_TOLERANCE_MS: 600,
      PLAYBACK_METADATA_QUERY_LIMIT: 1000,
      PLAYBACK_METADATA_EVENT_LIMIT: 200,
    });

    db = new DatabaseService(pool);
    playbackRepository = new PlaybackRepository(db, configService);
    playbackFramesRepository = new PlaybackFramesRepository(db);
    frigateAdapter = new FrigateRecordingAdapter(configService);
    playbackService = new PlaybackService(playbackRepository, frigateAdapter, configService);
    playbackMetadataService = new PlaybackMetadataService(
      playbackService,
      playbackFramesRepository,
      configService,
    );
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE TABLE playback_frames, events CASCADE');
    frigateState.cameraFps = {};
    frigateState.recordings = {};
    frigateState.requests = [];
  });

  afterAll(async () => {
    await pool?.end();
    if (frigateServer) {
      await new Promise<void>((resolveClose) => {
        frigateServer?.close(() => resolveClose());
      });
    }
    await postgresContainer?.stop();
  });

  describe('playback_frames persistence, codec roundtrip, and retention pruning', () => {
    it('persists encoded person boxes through PlaybackFramesService and reads normalized frames ascending by time range', async () => {
      const framesConfig = new ConfigService({
        PLAYBACK_METADATA_SAMPLE_MS: 50,
        PLAYBACK_METADATA_MAX_AGE_MS: 5000,
        PLAYBACK_METADATA_CACHE_MS: 60_000,
        PLAYBACK_METADATA_TOLERANCE_MS: 600,
        PLAYBACK_METADATA_RETENTION_DAYS: 7,
        PLAYBACK_METADATA_PRUNE_LIMIT: 1000,
        PLAYBACK_MAX_CAMERAS: 100,
      });
      const framesService = new PlaybackFramesService(playbackFramesRepository, framesConfig);
      framesService.onModuleInit();

      try {
        const t1 = Date.now() - 25;
        // Camera A1 uses 1920x1080 from camera_frigate_settings; non-person label is filtered out.
        framesService.enqueue({
          camera: households.cameraA1.slug,
          frameTime: t1 / 1000,
          objects: [
            { label: 'person', score: 0.92, box: [192, 108, 960, 648], observedAt: t1 / 1000 },
            { label: 'car', score: 0.99, box: [0, 0, 500, 500], observedAt: t1 / 1000 },
          ],
        });

        await waitForCondition(async () => {
          const rows = await playbackFramesRepository.frames(
            households.cameraA1.id,
            t1 - 1000,
            t1 + 1000,
            10,
          );
          return rows.length === 1;
        });

        // Wait past PLAYBACK_METADATA_SAMPLE_MS before enqueueing next samples.
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 70));

        const t2 = Date.now() - 15;
        // Empty objects array persists as an analyzed empty frame; corrupt pixel box is skipped.
        framesService.enqueue({
          camera: households.cameraA1.slug,
          frameTime: t2 / 1000,
          objects: [],
        });
        framesService.enqueue({
          camera: households.cameraA2.slug,
          frameTime: t2 / 1000,
          objects: [
            { label: 'person', score: 0.85, box: [128, 72, 640, 432], observedAt: t2 / 1000 },
            { label: 'person', score: 0.77, box: [640, 360, 1152, 648], observedAt: t2 / 1000 },
          ],
        });

        await waitForCondition(async () => {
          const [a1Rows, a2Rows] = await Promise.all([
            playbackFramesRepository.frames(households.cameraA1.id, t1 - 1000, t2 + 1000, 10),
            playbackFramesRepository.frames(households.cameraA2.id, t2 - 1000, t2 + 1000, 10),
          ]);
          return a1Rows.length === 2 && a2Rows.length === 1;
        });

        await new Promise((resolveDelay) => setTimeout(resolveDelay, 70));

        const tCorrupt = Date.now() - 10;
        framesService.enqueue({
          camera: households.cameraA1.slug,
          frameTime: tCorrupt / 1000,
          objects: [
            { label: 'person', score: 0.91, box: [0, 0, 5000, 5000], observedAt: tCorrupt / 1000 },
          ],
        });
        // Sentinel empty frame on Camera A2 proves the flush batch containing tCorrupt completed.
        framesService.enqueue({
          camera: households.cameraA2.slug,
          frameTime: tCorrupt / 1000,
          objects: [],
        });
        await waitForCondition(async () => {
          const rows = await playbackFramesRepository.frames(
            households.cameraA2.id,
            t2 - 1000,
            tCorrupt + 1000,
            10,
          );
          return rows.length === 2;
        });

        const a1Frames = await playbackFramesRepository.frames(
          households.cameraA1.id,
          t1 - 1000,
          tCorrupt + 1000,
          100,
        );
        expect(a1Frames).toHaveLength(2);
        expect(a1Frames[0].at.getTime()).toBe(t1);
        expect(a1Frames[0].boxes).toEqual([
          { label: 'person', x: 0.1, y: 0.1, width: 0.4, height: 0.5, confidence: 0.92 },
        ]);
        expect(a1Frames[1].at.getTime()).toBe(t2);
        expect(a1Frames[1].boxes).toEqual([]);

        // Query restricted to [t1, t1] excludes t2; duplicate primary key insert is ignored.
        await playbackFramesRepository.insert(households.cameraA1.id, t1, []);
        const narrowed = await playbackFramesRepository.frames(households.cameraA1.id, t1, t1, 10);
        expect(narrowed).toHaveLength(1);
        expect(narrowed[0].boxes).toHaveLength(1);

        // Camera A2 uses fallback 1280x720 geometry from cameras table.
        const a2Frames = await playbackFramesRepository.frames(
          households.cameraA2.id,
          t2 - 1000,
          tCorrupt + 1000,
          10,
        );
        expect(a2Frames).toHaveLength(2);
        expect(a2Frames[0].at.getTime()).toBe(t2);
        expect(a2Frames[0].boxes).toEqual([
          { label: 'person', x: 0.1, y: 0.1, width: 0.4, height: 0.5, confidence: 0.85 },
          { label: 'person', x: 0.5, y: 0.5, width: 0.4, height: 0.4, confidence: 0.77 },
        ]);
        expect(a2Frames[1].at.getTime()).toBe(tCorrupt);
        expect(a2Frames[1].boxes).toEqual([]);
      } finally {
        framesService.onModuleDestroy();
      }
    });

    it('roundtrips multi-label detection boxes through PlaybackFramesRepository and prunes expired frames by retention window and limit', async () => {
      const nowMs = Date.now();
      const tenDaysAgoMs = nowMs - 10 * DAY_MS;
      const eightDaysAgoMs = nowMs - 8 * DAY_MS;
      const twoDaysAgoMs = nowMs - 2 * DAY_MS;
      const oneHourAgoMs = nowMs - 3_600_000;

      const multiLabelBoxes: PlaybackBox[] = [
        { label: 'person', x: 0.12, y: 0.15, width: 0.25, height: 0.55, confidence: 0.91 },
        { label: 'fall', x: 0.35, y: 0.45, width: 0.4, height: 0.2, confidence: 0.88 },
        { label: 'fire', x: 0.05, y: 0.05, width: 0.15, height: 0.15, confidence: 0.83 },
        { label: 'smoke', x: 0.6, y: 0.1, width: 0.3, height: 0.25, confidence: 0.79 },
      ];

      await playbackFramesRepository.insert(households.cameraA1.id, tenDaysAgoMs, [
        multiLabelBoxes[0],
      ]);
      await playbackFramesRepository.insert(households.cameraA1.id, eightDaysAgoMs, [
        multiLabelBoxes[1],
      ]);
      await playbackFramesRepository.insert(households.cameraA1.id, twoDaysAgoMs, multiLabelBoxes);
      await playbackFramesRepository.insert(households.cameraA1.id, oneHourAgoMs, [
        multiLabelBoxes[2],
        multiLabelBoxes[3],
      ]);
      await playbackFramesRepository.insert(households.cameraB1.id, tenDaysAgoMs, [
        multiLabelBoxes[0],
      ]);

      const windowRows = await playbackFramesRepository.frames(
        households.cameraA1.id,
        eightDaysAgoMs,
        twoDaysAgoMs,
        100,
      );
      expect(windowRows.map((row) => row.at.getTime())).toEqual([eightDaysAgoMs, twoDaysAgoMs]);
      expect(windowRows[1].boxes).toEqual(multiLabelBoxes);

      // Prune with limit=1 removes only one oldest expired row across playback_frames.
      await playbackFramesRepository.prune(7, 1);
      const afterSinglePrune = await pool.query<{ camera_id: string; observed_at: Date }>(
        'SELECT camera_id, observed_at FROM playback_frames ORDER BY observed_at ASC',
      );
      expect(afterSinglePrune.rows).toHaveLength(4);
      expect(afterSinglePrune.rows[0].observed_at.getTime()).toBe(tenDaysAgoMs);

      // Second prune removes all remaining expired rows older than 7 days while keeping recent ones.
      await playbackFramesRepository.prune(7, 100);
      const remainingA1 = await playbackFramesRepository.frames(
        households.cameraA1.id,
        0,
        nowMs + 1000,
        100,
      );
      const remainingB1 = await playbackFramesRepository.frames(
        households.cameraB1.id,
        0,
        nowMs + 1000,
        100,
      );

      expect(remainingA1.map((row) => row.at.getTime())).toEqual([twoDaysAgoMs, oneHourAgoMs]);
      expect(remainingA1[0].boxes).toEqual(multiLabelBoxes);
      expect(remainingA1[1].boxes).toEqual([multiLabelBoxes[2], multiLabelBoxes[3]]);
      expect(remainingB1).toEqual([]);
    });
  });

  describe('Vietnam timezone (Asia/Ho_Chi_Minh) date and camera filtering', () => {
    it('filters Frigate recording segments strictly to the Asia/Ho_Chi_Minh day window across UTC midnight boundaries', async () => {
      const targetDate = '2026-01-15';
      const bounds = recordingDayBounds(targetDate, VN_TIMEZONE);
      expect(new Date(bounds.start * 1000).toISOString()).toBe('2026-01-14T17:00:00.000Z');
      expect(new Date(bounds.end * 1000).toISOString()).toBe('2026-01-15T17:00:00.000Z');

      frigateState.cameraFps[households.cameraA1.slug] = 5;
      frigateState.recordings[households.cameraA1.slug] = [
        // 23:50 - 23:59 ICT on 2026-01-14 (outside 2026-01-15 ICT)
        {
          start_time: Date.parse('2026-01-14T16:50:00.000Z') / 1000,
          end_time: Date.parse('2026-01-14T16:59:00.000Z') / 1000,
          motion: 0,
        },
        // Spans 23:59:30 ICT Jan 14 -> 00:01:30 ICT Jan 15 (must be trimmed to 17:00:00Z start)
        {
          start_time: Date.parse('2026-01-14T16:59:30.000Z') / 1000,
          end_time: Date.parse('2026-01-14T17:01:30.000Z') / 1000,
          motion: 4,
        },
        // Spans 23:59:00 ICT Jan 15 -> 00:02:00 ICT Jan 16 (must be trimmed to 17:00:00Z end)
        {
          start_time: Date.parse('2026-01-15T16:59:00.000Z') / 1000,
          end_time: Date.parse('2026-01-15T17:02:00.000Z') / 1000,
          motion: 0,
        },
        // 00:05 - 00:06 ICT on 2026-01-16 (outside 2026-01-15 ICT)
        {
          start_time: Date.parse('2026-01-15T17:05:00.000Z') / 1000,
          end_time: Date.parse('2026-01-15T17:06:00.000Z') / 1000,
          motion: 2,
        },
      ];
      frigateState.recordings[households.cameraA2.slug] = [
        {
          start_time: Date.parse('2026-01-15T03:00:00.000Z') / 1000,
          end_time: Date.parse('2026-01-15T03:01:00.000Z') / 1000,
          motion: 1,
        },
      ];

      const day = await playbackService.day(households.ownerA, households.cameraA1.id, targetDate);

      expect(day.cameraId).toBe(households.cameraA1.id);
      expect(day.date).toBe(targetDate);
      expect(day.timeZone).toBe(VN_TIMEZONE);
      expect(day.dayStartAt).toBe('2026-01-14T17:00:00.000Z');
      expect(day.dayEndAt).toBe('2026-01-15T17:00:00.000Z');
      expect(day.sourceStatus).toBe('receiving');
      expect(day.recordingEnabled).toBe(true);
      expect(day.retentionDays).toBe(7);
      expect(day.segments).toEqual([
        {
          id: String(bounds.start),
          startAt: '2026-01-14T17:00:00.000Z',
          endAt: '2026-01-14T17:01:30.000Z',
          durationSeconds: 90,
          hasMotion: true,
        },
        {
          id: String(Date.parse('2026-01-15T16:59:00.000Z') / 1000),
          startAt: '2026-01-15T16:59:00.000Z',
          endAt: '2026-01-15T17:00:00.000Z',
          durationSeconds: 60,
          hasMotion: false,
        },
      ]);
      expect(frigateState.requests).toContain(
        `/api/${households.cameraA1.slug}/recordings?after=${bounds.start}&before=${bounds.end}`,
      );

      // Valid bounded clip streams MP4 from Frigate HTTP boundary; gapped interval is rejected.
      const clip = await playbackService.clip(
        households.ownerA,
        households.cameraA1.id,
        '2026-01-14T17:00:00.000Z',
        '2026-01-14T17:01:00.000Z',
      );
      expect(clip).toEqual(frigateState.clipBytes);

      await expect(
        playbackService.clip(
          households.ownerA,
          households.cameraA1.id,
          '2026-01-14T17:00:30.000Z',
          '2026-01-14T17:02:00.000Z',
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('filters PostgreSQL events and playback_frames to the target camera and Vietnam recording day window sorted chronologically', async () => {
      const targetDate = '2026-01-15';
      const bounds = recordingDayBounds(targetDate, VN_TIMEZONE);
      const dayStartMs = bounds.start * 1000; // 2026-01-14T17:00:00.000Z
      const dayEndMs = bounds.end * 1000; // 2026-01-15T17:00:00.000Z

      const insertEvent = async (
        cameraId: string,
        eventType: 'PERSON_DETECTED' | 'FALL_DETECTED' | 'FIRE_SMOKE_DETECTED',
        detectedAtIso: string,
        aiResults: unknown[] = [],
      ): Promise<string> => {
        const result = await pool.query<IdRow>(
          `INSERT INTO events (camera_id, event_type, detected_at, ai_results)
           VALUES ($1, $2, $3::timestamptz, $4::jsonb)
           RETURNING id`,
          [cameraId, eventType, detectedAtIso, JSON.stringify(aiResults)],
        );
        return result.rows[0].id;
      };

      // Outside target VN day (23:59 ICT on 2026-01-14)
      await insertEvent(households.cameraA1.id, 'PERSON_DETECTED', '2026-01-14T16:59:00.000Z');

      // Inside target VN day [2026-01-14T17:00:00Z, 2026-01-15T17:00:00Z) inserted out of order
      const evEveningId = await insertEvent(
        households.cameraA1.id,
        'FIRE_SMOKE_DETECTED',
        '2026-01-15T16:59:00.000Z',
      );
      const evStartId = await insertEvent(
        households.cameraA1.id,
        'PERSON_DETECTED',
        '2026-01-14T17:00:00.000Z',
      );
      const evFallId = await insertEvent(
        households.cameraA1.id,
        'FALL_DETECTED',
        '2026-01-14T17:01:00.000Z',
        [
          {
            status: 'SUCCESS',
            label: 'FALL_DETECTED',
            confidence: 0.94,
            boundingBox: { x: 0.25, y: 0.3, width: 0.35, height: 0.45 },
            metadata: { confirmedAt: '2026-01-14T17:01:05.000Z' },
          },
        ],
      );

      // Exact exclusive end (00:00 ICT on 2026-01-16) and 00:01 ICT next day -> excluded from [start, end)
      await insertEvent(households.cameraA1.id, 'PERSON_DETECTED', '2026-01-15T17:00:00.000Z');
      await insertEvent(households.cameraA1.id, 'PERSON_DETECTED', '2026-01-15T17:01:00.000Z');

      // Other cameras inside target VN day -> excluded for Camera A1
      await insertEvent(households.cameraA2.id, 'PERSON_DETECTED', '2026-01-14T17:00:30.000Z');
      await insertEvent(households.cameraB1.id, 'FALL_DETECTED', '2026-01-14T17:00:45.000Z');

      const dayEvents = await playbackFramesRepository.events(
        households.cameraA1.id,
        dayStartMs,
        dayEndMs - 1,
        200,
      );
      expect(dayEvents.map((row) => row.id)).toEqual([evStartId, evFallId, evEveningId]);
      expect(dayEvents.map((row) => row.detected_at.toISOString())).toEqual([
        '2026-01-14T17:00:00.000Z',
        '2026-01-14T17:01:00.000Z',
        '2026-01-15T16:59:00.000Z',
      ]);

      // Seed playback_frames across midnight boundary and verify PlaybackMetadataService merges & sorts.
      const frameBoxA1: PlaybackBox = {
        label: 'person',
        x: 0.1,
        y: 0.2,
        width: 0.3,
        height: 0.4,
        confidence: 0.89,
      };
      await playbackFramesRepository.insert(
        households.cameraA1.id,
        Date.parse('2026-01-14T16:59:00.000Z'),
        [frameBoxA1],
      );
      await playbackFramesRepository.insert(
        households.cameraA1.id,
        Date.parse('2026-01-14T17:00:20.000Z'),
        [frameBoxA1],
      );
      await playbackFramesRepository.insert(
        households.cameraA1.id,
        Date.parse('2026-01-14T17:01:20.000Z'),
        [],
      );
      await playbackFramesRepository.insert(
        households.cameraA2.id,
        Date.parse('2026-01-14T17:00:25.000Z'),
        [frameBoxA1],
      );
      await playbackFramesRepository.insert(
        households.cameraB1.id,
        Date.parse('2026-01-14T17:00:35.000Z'),
        [frameBoxA1],
      );

      const metadata = await playbackMetadataService.interval(
        households.ownerA,
        households.cameraA1.id,
        '2026-01-14T17:00:00.000Z',
        '2026-01-14T17:01:30.000Z',
      );

      expect(metadata.toleranceMs).toBe(600);
      expect(metadata.events).toEqual([
        { id: evStartId, label: 'person', at: '2026-01-14T17:00:00.000Z' },
        { id: evFallId, label: 'fall', at: '2026-01-14T17:01:00.000Z' },
      ]);
      expect(metadata.frames).toEqual([
        { at: '2026-01-14T17:00:20.000Z', boxes: [frameBoxA1] },
        {
          at: '2026-01-14T17:01:05.000Z',
          boxes: [{ label: 'fall', x: 0.25, y: 0.3, width: 0.35, height: 0.45, confidence: 0.94 }],
        },
        { at: '2026-01-14T17:01:20.000Z', boxes: [] },
      ]);
    });
  });

  describe('Cross-household and viewer grant isolation on PostgreSQL', () => {
    it('scopes PlaybackRepository.cameras strictly to the actor household and playback grants without leaking slug', async () => {
      const ownerACameras = await playbackService.cameras(households.ownerA);
      expect(ownerACameras.data.map((camera) => camera.id)).toEqual([
        households.cameraA1.id,
        households.cameraA2.id,
      ]);
      expect(ownerACameras.data[0]).not.toHaveProperty('slug');

      const caregiverACameras = await playbackService.cameras(households.caregiverA);
      expect(caregiverACameras.data.map((camera) => camera.id)).toEqual([
        households.cameraA1.id,
        households.cameraA2.id,
      ]);

      const ownerBCameras = await playbackService.cameras(households.ownerB);
      expect(ownerBCameras.data.map((camera) => camera.id)).toEqual([households.cameraB1.id]);

      const viewerACameras = await playbackService.cameras(households.viewerAGrantedA1);
      expect(viewerACameras.data.map((camera) => camera.id)).toEqual([households.cameraA1.id]);

      const viewerLiveOnlyCameras = await playbackService.cameras(households.viewerALiveOnly);
      expect(viewerLiveOnlyCameras.data).toEqual([]);
    });

    it('rejects cross-household and unauthorized-viewer requests for day segments, timeline metadata, and clips with NotFoundException without contacting Frigate', async () => {
      const box: PlaybackBox = {
        label: 'person',
        x: 0.1,
        y: 0.1,
        width: 0.2,
        height: 0.3,
        confidence: 0.95,
      };
      await playbackFramesRepository.insert(
        households.cameraA1.id,
        Date.parse('2026-01-15T08:00:10.000Z'),
        [box],
      );
      await pool.query(
        `INSERT INTO events (camera_id, event_type, detected_at, ai_results)
         VALUES ($1, 'PERSON_DETECTED', '2026-01-15T08:00:15.000Z', '[]'::jsonb)`,
        [households.cameraA1.id],
      );
      frigateState.recordings[households.cameraA1.slug] = [
        {
          start_time: Date.parse('2026-01-15T08:00:00.000Z') / 1000,
          end_time: Date.parse('2026-01-15T08:01:00.000Z') / 1000,
          motion: 1,
        },
      ];

      const startAt = '2026-01-15T08:00:00.000Z';
      const endAt = '2026-01-15T08:00:30.000Z';

      // Owner B cannot read Owner A's Camera A1 day segments, metadata, or clip.
      await expect(
        playbackService.day(households.ownerB, households.cameraA1.id, '2026-01-15'),
      ).rejects.toThrow(NotFoundException);
      await expect(
        playbackMetadataService.interval(households.ownerB, households.cameraA1.id, startAt, endAt),
      ).rejects.toThrow(NotFoundException);
      await expect(
        playbackService.clip(households.ownerB, households.cameraA1.id, startAt, endAt),
      ).rejects.toThrow(NotFoundException);

      // Viewer A lacks can_playback grant on Camera A2.
      await expect(
        playbackService.day(households.viewerAGrantedA1, households.cameraA2.id, '2026-01-15'),
      ).rejects.toThrow(NotFoundException);
      await expect(
        playbackMetadataService.interval(
          households.viewerAGrantedA1,
          households.cameraA2.id,
          startAt,
          endAt,
        ),
      ).rejects.toThrow(NotFoundException);
      await expect(
        playbackService.clip(households.viewerAGrantedA1, households.cameraA2.id, startAt, endAt),
      ).rejects.toThrow(NotFoundException);

      // Viewer with only can_live=TRUE (can_playback=FALSE) on Camera A1 is also rejected.
      await expect(
        playbackService.day(households.viewerALiveOnly, households.cameraA1.id, '2026-01-15'),
      ).rejects.toThrow(NotFoundException);
      await expect(
        playbackMetadataService.interval(
          households.viewerALiveOnly,
          households.cameraA1.id,
          startAt,
          endAt,
        ),
      ).rejects.toThrow(NotFoundException);
      await expect(
        playbackService.clip(households.viewerALiveOnly, households.cameraA1.id, startAt, endAt),
      ).rejects.toThrow(NotFoundException);

      // None of the unauthorized requests touched the external Frigate HTTP archive.
      expect(frigateState.requests).toEqual([]);

      // Viewer A with can_playback=TRUE on Camera A1 succeeds and sees Camera A1 metadata only.
      const permittedMeta = await playbackMetadataService.interval(
        households.viewerAGrantedA1,
        households.cameraA1.id,
        startAt,
        endAt,
      );
      expect(permittedMeta.events).toHaveLength(1);
      expect(permittedMeta.frames).toEqual([{ at: '2026-01-15T08:00:10.000Z', boxes: [box] }]);
    });
  });
});
