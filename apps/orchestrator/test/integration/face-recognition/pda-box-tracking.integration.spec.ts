import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as vm from 'node:vm';
import mqtt, { MqttClient } from 'mqtt';
import { Pool } from 'pg';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import * as ts from 'typescript';
import { AiResultsService } from '../../../src/ai-results/ai-results.service';
import { CameraSourcesRepository } from '../../../src/camera-sources/camera-sources.repository';
import { CameraSourcesService } from '../../../src/camera-sources/camera-sources.service';
import { MediaMtxService } from '../../../src/camera-sources/media-mtx.service';
import { RtspSourceTesterService } from '../../../src/camera-sources/rtsp-source-tester.service';
import type {
  ISourceRunner,
  SourceRunOptions,
  SourceRunResult,
} from '../../../src/camera-sources/source-runner.interface';
import { CamerasRepository } from '../../../src/cameras/cameras.repository';
import { CamerasService } from '../../../src/cameras/cameras.service';
import type { CameraDebugStream } from '../../../src/cameras/cameras.types';
import { EventsRepository } from '../../../src/events/events.repository';
import { FrigateClientService } from '../../../src/frigate/frigate-client.service';
import { FrigateConfigService } from '../../../src/frigate/frigate-config.service';
import { FrigateDetectionTrackerService } from '../../../src/frigate/frigate-detection-tracker.service';
import { FrigateSyncService } from '../../../src/frigate/frigate-sync.service';
import { MqttConsumerService } from '../../../src/ingestion/mqtt-consumer.service';
import { ZoneResultProducerService } from '../../../src/ingestion/zone-result-producer.service';
import { EventMediaRepository } from '../../../src/media/event-media.repository';
import { MediaService } from '../../../src/media/media.service';
import type {
  IStorageService,
  PresignedUrlResult,
  UploadResult,
} from '../../../src/storage/storage.interface';

const MQTT_PORT = 1883;
const POSTGRES_PORT = 5432;
const MQTT_TOPIC_FRIGATE = 'frigate/events';
const MQTT_TOPIC_CAMERA_FRAMES = 'frigate/camerai/frames';
const ACCEPTANCE_TIMEOUT_MS = 5_000;
const CONTAINER_STARTUP_TIMEOUT_MS = 120_000;

const CAMERA_A_SLUG = 'cam_living_room';
const CAMERA_B_SLUG = 'cam_hallway';

interface IdRow {
  id: string;
}

interface EventRow {
  track_id: string;
  event_type: string;
  detection_confidence: string;
  camera_id: string | null;
}

interface SeededCameras {
  actorId: string;
  cameraAId: string;
  cameraBId: string;
}

interface BridgeNormalizedBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface BridgeFrameObject {
  id: string;
  label: string;
  score: number;
  box: number[];
  observedAt: number;
  isMoving: boolean;
  sourceSessionId: string | null;
  canonicalTrackId?: string;
}

interface BridgeFramePayload {
  camera: string;
  frameTime: number;
  objects: BridgeFrameObject[];
}

interface BridgeExecutionResult {
  frames: BridgeFramePayload[];
  normalizedBoxes: BridgeNormalizedBox[];
}

interface LiveDetectedPerson {
  id?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  label?: string;
}

interface LivePersonTrackerInstance {
  clear(): void;
  update(frames: NonNullable<CameraDebugStream['detectionFrames']>, renderTime?: number): void;
  get(
    now: number,
    fit?: { width: number; height: number },
    pipelineAgeMs?: number,
    renderNow?: number,
  ): LiveDetectedPerson[];
}

interface LivePersonTrackerModule {
  LivePersonTracker: new () => LivePersonTrackerInstance;
  TRACK_HOLD_MS: number;
  STREAM_STALE_MS: number;
}

class UnusedStorageService implements IStorageService {
  download(_key: string): Promise<Buffer> {
    throw new Error('Unused storage download in pda-box-tracking integration test');
  }

  upload(_key: string, _body: Buffer, _contentType: string): Promise<UploadResult> {
    throw new Error('Unused storage upload in pda-box-tracking integration test');
  }

  getPresignedUrl(_key: string, _expiresInSeconds?: number): Promise<PresignedUrlResult> {
    throw new Error('Unused presigned URL in pda-box-tracking integration test');
  }
}

class IdleSourceRunner implements ISourceRunner {
  start(_options: SourceRunOptions): Promise<SourceRunResult> {
    return Promise.resolve({ success: false, errorCode: 'UNUSED' });
  }

  stop(_cameraId: string): Promise<boolean> {
    return Promise.resolve(false);
  }

  isRunning(_cameraId: string): boolean {
    return false;
  }

  getPid(_cameraId: string): number | undefined {
    return undefined;
  }

  cleanup(): Promise<void> {
    return Promise.resolve();
  }
}

function loadLivePersonTrackerModule(): LivePersonTrackerModule {
  const trackerPath = resolve(
    __dirname,
    '../../../../../apps/web/src/components/cameras/live/live-person-tracker.ts',
  );
  const source = readFileSync(trackerPath, 'utf8');
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const exportsObj: Record<string, unknown> = {};
  const moduleObj = { exports: exportsObj };
  const context = vm.createContext({
    exports: exportsObj,
    module: moduleObj,
  });
  vm.runInContext(compiled.outputText, context, { filename: trackerPath });
  return moduleObj.exports as unknown as LivePersonTrackerModule;
}

function resolvePythonExecutable(): string {
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const candidate of candidates) {
    try {
      execFileSync(candidate, ['--version'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // Try next Python binary candidate.
    }
  }
  throw new Error('Python executable is required to execute bridge.py frame_payload/normalize_box');
}

function runBridgeFramePayloads(
  pythonBin: string,
  rawTuples: unknown[],
  boxDimensions: Array<{
    boxXyxy: [number, number, number, number];
    width: number;
    height: number;
  }>,
): BridgeExecutionResult {
  const bridgeDir = resolve(__dirname, '../../../../../infra/frigate/frame-metadata');
  const script = [
    'import json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import bridge',
    'from track_stabilizer import TrackStabilizer',
    'data = json.loads(sys.stdin.read())',
    'stabilizer = TrackStabilizer()',
    'frames = [bridge.frame_payload(tuple(item), stabilizer=stabilizer) for item in data["tuples"]]',
    'normalized = [bridge.normalize_box([b["boxXyxy"][1], b["boxXyxy"][0], b["boxXyxy"][3], b["boxXyxy"][2]], b["width"], b["height"]) for b in data["boxes"]]',
    'print(json.dumps({"frames": frames, "normalizedBoxes": normalized}))',
  ].join('\n');

  const stdout = execFileSync(pythonBin, ['-c', script, bridgeDir], {
    input: JSON.stringify({ tuples: rawTuples, boxes: boxDimensions }),
    encoding: 'utf8',
    env: {
      ...process.env,
      FRIGATE_TRACK_STABILIZER_ENABLED: 'true',
      FRIGATE_FRAME_OBJECT_MAX_AGE_SECONDS: '5.0',
    },
  });
  return JSON.parse(stdout) as BridgeExecutionResult;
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

async function seedCameras(pool: Pool): Promise<SeededCameras> {
  const userResult = await pool.query<IdRow>(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    ['pda-box@example.test', 'test-only-password-hash', 'PDA Box Test User', 'ADMIN'],
  );
  const actorId = userResult.rows[0]?.id;
  if (!actorId) throw new Error('Failed to seed test user');

  const deviceResult = await pool.query<IdRow>(
    `INSERT INTO devices (owner_user_id, name, device_type, status)
     VALUES ($1, $2, $3, $4)
     RETURNING id`,
    [actorId, 'PDA Box Gateway', 'EDGE_GATEWAY', 'ONLINE'],
  );
  const deviceId = deviceResult.rows[0]?.id;
  if (!deviceId) throw new Error('Failed to seed test device');

  const insertCamera = async (
    name: string,
    slug: string,
    width: number,
    height: number,
  ): Promise<string> => {
    const camResult = await pool.query<IdRow>(
      `INSERT INTO cameras (device_id, name, slug, rtsp_url, detect_width, detect_height, is_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, true)
       RETURNING id`,
      [deviceId, name, slug, `rtsp://mediamtx:8554/${slug}`, width, height],
    );
    const cameraId = camResult.rows[0]?.id;
    if (!cameraId) throw new Error(`Failed to seed camera ${slug}`);

    await pool.query(
      `INSERT INTO camera_sources (camera_id, source_type, rtsp_url, status)
       VALUES ($1, 'RTSP', $2, 'ONLINE')`,
      [cameraId, `rtsp://mediamtx:8554/${slug}`],
    );
    await pool.query(
      `INSERT INTO camera_frigate_settings (
         camera_id, detect_width, detect_height, detect_fps,
         config_version, applied_version, sync_status
       ) VALUES ($1, $2, $3, 5, 1, 1, 'SYNCED')`,
      [cameraId, width, height],
    );
    return cameraId;
  };

  const cameraAId = await insertCamera('Camera A Living', CAMERA_A_SLUG, 1280, 720);
  const cameraBId = await insertCamera('Camera B Hallway', CAMERA_B_SLUG, 1920, 1080);

  return { actorId, cameraAId, cameraBId };
}

async function connectMqttClient(brokerUrl: string): Promise<MqttClient> {
  return await new Promise<MqttClient>((resolveConnection, rejectConnection) => {
    const client = mqtt.connect(brokerUrl, {
      clientId: `pda-box-pub-${randomUUID()}`,
      reconnectPeriod: 0,
    });
    client.once('connect', () => resolveConnection(client));
    client.once('error', rejectConnection);
  });
}

async function publishMqtt(client: MqttClient, topic: string, payload: string): Promise<void> {
  await new Promise<void>((resolvePublish, rejectPublish) => {
    client.publish(topic, payload, { qos: 1 }, (error) => {
      if (error) {
        rejectPublish(error);
        return;
      }
      resolvePublish();
    });
  });
}

async function closeMqttClient(client: MqttClient): Promise<void> {
  await new Promise<void>((resolveClose, rejectClose) => {
    client.end(false, {}, (error) => {
      if (error) {
        rejectClose(error);
        return;
      }
      resolveClose();
    });
  });
}

async function waitUntil(
  condition: () => boolean | Promise<boolean>,
  failureMessage: string,
  timeoutMs = ACCEPTANCE_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await delay(50);
  }
  throw new Error(failureMessage);
}

function loggerContains(spy: jest.SpyInstance, expectedMessage: string): boolean {
  return spy.mock.calls.some((call: unknown[]) =>
    call.some((value: unknown) => typeof value === 'string' && value.includes(expectedMessage)),
  );
}

function buildFrigateEventPayload(params: {
  type: 'new' | 'update' | 'end';
  id: string;
  camera: string;
  frameTimeSec: number;
  startTimeSec: number;
  score: number;
  box: [number, number, number, number];
}): string {
  return JSON.stringify({
    type: params.type,
    after: {
      id: params.id,
      camera: params.camera,
      frame_time: params.frameTimeSec,
      start_time: params.startTimeSec,
      end_time: params.type === 'end' ? params.frameTimeSec : null,
      label: 'person',
      score: params.score,
      box: params.box,
      current_zones: [],
      has_snapshot: false,
      has_clip: false,
    },
  });
}

describe('PDA-BOX-001: Frigate + bridge.py -> MQTT -> FrigateDetectionTracker -> CamerasService -> LivePersonTracker E2E', () => {
  jest.setTimeout(CONTAINER_STARTUP_TIMEOUT_MS);

  const { LivePersonTracker, TRACK_HOLD_MS, STREAM_STALE_MS } = loadLivePersonTrackerModule();
  const pythonBin = resolvePythonExecutable();

  let postgresContainer: StartedTestContainer;
  let mosquittoContainer: StartedTestContainer;
  let pool: Pool;
  let brokerUrl: string;
  let seeded: SeededCameras;
  let consumer: MqttConsumerService | null = null;
  let publisher: MqttClient | null = null;
  let logSpy: jest.SpyInstance;

  beforeAll(async () => {
    [postgresContainer, mosquittoContainer] = await Promise.all([
      new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_DB: 'camerai_pda_box',
          POSTGRES_USER: 'camerai_test',
          POSTGRES_PASSWORD: 'camerai_test_password',
        })
        .withExposedPorts(POSTGRES_PORT)
        .withHealthCheck({
          test: ['CMD-SHELL', 'pg_isready -U camerai_test -d camerai_pda_box'],
          interval: 1000,
          timeout: 3000,
          retries: 30,
        })
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .withStartupTimeout(CONTAINER_STARTUP_TIMEOUT_MS)
        .start(),
      new GenericContainer('eclipse-mosquitto:2')
        .withCopyContentToContainer([
          {
            content: [
              'listener 1883 0.0.0.0',
              'allow_anonymous true',
              'persistence false',
              'log_dest stdout',
              'log_type all',
            ].join('\n'),
            target: '/mosquitto/config/mosquitto.conf',
          },
        ])
        .withExposedPorts(MQTT_PORT)
        .withWaitStrategy(Wait.forLogMessage(/mosquitto version .* running/))
        .withStartupTimeout(CONTAINER_STARTUP_TIMEOUT_MS)
        .start(),
    ]);

    pool = new Pool({
      host: postgresContainer.getHost(),
      port: postgresContainer.getMappedPort(POSTGRES_PORT),
      database: 'camerai_pda_box',
      user: 'camerai_test',
      password: 'camerai_test_password',
      max: 5,
    });
    brokerUrl = `mqtt://${mosquittoContainer.getHost()}:${mosquittoContainer.getMappedPort(MQTT_PORT)}`;

    await runMigrations(pool);
    seeded = await seedCameras(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE TABLE events CASCADE;');
    logSpy = jest.spyOn(Logger.prototype, 'log');
  });

  afterEach(async () => {
    consumer?.disconnect();
    consumer = null;

    if (publisher) {
      await closeMqttClient(publisher);
      publisher = null;
    }

    logSpy?.mockRestore();
  });

  afterAll(async () => {
    await pool?.end();

    const stopContainers: Promise<unknown>[] = [];
    if (postgresContainer) stopContainers.push(postgresContainer.stop());
    if (mosquittoContainer) stopContainers.push(mosquittoContainer.stop());
    await Promise.all(stopContainers);
  });

  function createPipeline(overrides: Record<string, string> = {}): {
    detectionTracker: FrigateDetectionTrackerService;
    camerasService: CamerasService;
    consumer: MqttConsumerService;
  } {
    const configService = new ConfigService({
      MQTT_URL: brokerUrl,
      MQTT_CLIENT_ID: `pda-box-consumer-${randomUUID()}`,
      MQTT_TOPIC_FRIGATE,
      MQTT_TOPIC_CAMERA_FRAMES,
      FRIGATE_URL: 'http://127.0.0.1:1',
      ...overrides,
    });

    const eventsRepository = new EventsRepository(pool);
    const eventMediaRepository = new EventMediaRepository(pool);
    const storageService = new UnusedStorageService();
    const mediaService = new MediaService(configService, eventMediaRepository, storageService);
    const detectionTracker = new FrigateDetectionTrackerService(configService);

    const camerasRepository = new CamerasRepository(pool);
    const cameraSourcesService = new CameraSourcesService(
      new IdleSourceRunner(),
      new MediaMtxService(configService),
      new CameraSourcesRepository(pool),
      new RtspSourceTesterService(configService),
    );
    const frigateSyncService = new FrigateSyncService(
      configService,
      camerasRepository,
      new FrigateClientService(configService),
      new FrigateConfigService(configService),
    );
    const camerasService = new CamerasService(
      camerasRepository,
      storageService,
      cameraSourcesService,
      frigateSyncService,
      detectionTracker,
      configService,
    );

    const mqttConsumer = new MqttConsumerService(
      configService,
      eventsRepository,
      eventMediaRepository,
      mediaService,
      detectionTracker,
      new ZoneResultProducerService({ submit: jest.fn() } as unknown as AiResultsService),
    );

    consumer = mqttConsumer;
    return { detectionTracker, camerasService, consumer: mqttConsumer };
  }

  async function waitForMqttSubscription(): Promise<void> {
    await waitUntil(
      () => loggerContains(logSpy, 'Da subscribe cac topic MQTT.'),
      `MqttConsumerService did not subscribe within ${ACCEPTANCE_TIMEOUT_MS}ms`,
    );
  }

  function requireFrames(
    stream: CameraDebugStream,
  ): NonNullable<CameraDebugStream['detectionFrames']> {
    expect(stream.detectionFrames).toBeDefined();
    return stream.detectionFrames as NonNullable<CameraDebugStream['detectionFrames']>;
  }

  function assertInitialStreamAndTracker(
    streamA: CameraDebugStream,
    streamB: CameraDebugStream,
    trackId: string,
    expectedBox: BridgeNormalizedBox,
  ): {
    tracker: LivePersonTrackerInstance;
    frames: NonNullable<CameraDebugStream['detectionFrames']>;
  } {
    expect(streamA.cameraId).toBe(seeded.cameraAId);
    const frames = requireFrames(streamA);
    expect(frames).toHaveLength(1);
    const frame0Detections = frames[0].detections;
    expect(frame0Detections).toHaveLength(1);
    expect(frame0Detections[0].id).toBe(trackId);
    expect(frame0Detections[0].label).toBe('person');
    expect(frame0Detections[0].confidence).toBeCloseTo(0.91, 4);
    expect(frame0Detections[0].box).toEqual([0.2, 0.25, 0.8, 0.5]);
    expect(frame0Detections[0].footPoint).toEqual([0.375, 0.8]);
    // Active Frigate event detection uses default person box fit factor (0.75) around centerX=0.375
    expect(streamA.detections[0].box).toEqual([0.2, 0.28125, 0.8, 0.46875]);

    expect(streamB.detectionFrames).toEqual([]);
    expect(streamB.detections).toEqual([]);

    const tracker = new LivePersonTracker();
    const frame0TimeMs = frames[0].frameTime;
    tracker.update(frames, frame0TimeMs);
    const tracked0 = tracker.get(frame0TimeMs);
    expect(tracked0).toHaveLength(1);
    expect(tracked0[0].id).toBe(trackId);
    expect(tracked0[0].label).toBe('person');
    expect(tracked0[0].x).toBeCloseTo(expectedBox.x, 4);
    expect(tracked0[0].y).toBeCloseTo(expectedBox.y, 4);
    expect(tracked0[0].width).toBeCloseTo(expectedBox.width, 4);
    expect(tracked0[0].height).toBeCloseTo(expectedBox.height, 4);
    return { tracker, frames };
  }

  it('streams bridge.py frame_metadata + Frigate new/update events to CamerasService.getCameraDebugStream() and LivePersonTracker with Camera B isolated', async () => {
    const { camerasService, consumer: mqttConsumer } = createPipeline();
    const trackId = `pda-person-${randomUUID()}`;
    const t0Sec = (Date.now() - 400) / 1000;
    const t1Sec = (Date.now() - 100) / 1000;
    const box0: [number, number, number, number] = [320, 144, 640, 576];
    const box1: [number, number, number, number] = [448, 180, 768, 612];

    const bridgeOutput = runBridgeFramePayloads(
      pythonBin,
      [
        [
          CAMERA_A_SLUG,
          'frame-0',
          t0Sec,
          [
            {
              id: trackId,
              label: 'person',
              score: 0.91,
              box: box0,
              frame_time: t0Sec,
              start_time: t0Sec - 1,
              end_time: null,
              false_positive: false,
              motionless_count: 0,
              stationary: false,
            },
            {
              id: 'ignored-dog',
              label: 'dog',
              score: 0.99,
              box: [10, 10, 100, 100],
              frame_time: t0Sec,
              false_positive: false,
            },
            {
              id: 'ignored-fp',
              label: 'person',
              score: 0.95,
              box: [20, 20, 80, 80],
              frame_time: t0Sec,
              false_positive: true,
            },
          ],
          [],
          [],
        ],
        [
          CAMERA_A_SLUG,
          'frame-1',
          t1Sec,
          [
            {
              id: trackId,
              label: 'person',
              score: 0.95,
              box: box1,
              frame_time: t1Sec,
              start_time: t0Sec - 1,
              end_time: null,
              false_positive: false,
              motionless_count: 0,
              stationary: false,
            },
          ],
          [],
          [],
        ],
      ],
      [
        { boxXyxy: box0, width: 1280, height: 720 },
        { boxXyxy: box1, width: 1280, height: 720 },
      ],
    );

    publisher = await connectMqttClient(brokerUrl);
    mqttConsumer.connect();
    await waitForMqttSubscription();

    await publishMqtt(
      publisher,
      MQTT_TOPIC_FRIGATE,
      buildFrigateEventPayload({
        type: 'new',
        id: trackId,
        camera: CAMERA_A_SLUG,
        frameTimeSec: t0Sec,
        startTimeSec: t0Sec - 1,
        score: 0.91,
        box: box0,
      }),
    );
    await publishMqtt(publisher, MQTT_TOPIC_CAMERA_FRAMES, JSON.stringify(bridgeOutput.frames[0]));

    let streamA!: CameraDebugStream;
    await waitUntil(async () => {
      const dbResult = await pool.query<EventRow>(
        'SELECT track_id, event_type, detection_confidence, camera_id FROM events WHERE track_id = $1',
        [trackId],
      );
      if (dbResult.rows.length !== 1) return false;
      streamA = await camerasService.getCameraDebugStream(seeded.cameraAId, seeded.actorId);
      return (streamA.detectionFrames?.length ?? 0) === 1 && streamA.detections.length === 1;
    }, 'Camera A debug stream did not receive initial detectionFrames and active detection');

    const streamBInitial = await camerasService.getCameraDebugStream(
      seeded.cameraBId,
      seeded.actorId,
    );
    const { tracker } = assertInitialStreamAndTracker(
      streamA,
      streamBInitial,
      trackId,
      bridgeOutput.normalizedBoxes[0],
    );

    // Publish Frigate `update` event + moved bridge.py frame
    await publishMqtt(
      publisher,
      MQTT_TOPIC_FRIGATE,
      buildFrigateEventPayload({
        type: 'update',
        id: trackId,
        camera: CAMERA_A_SLUG,
        frameTimeSec: t1Sec,
        startTimeSec: t0Sec - 1,
        score: 0.95,
        box: box1,
      }),
    );
    await publishMqtt(publisher, MQTT_TOPIC_CAMERA_FRAMES, JSON.stringify(bridgeOutput.frames[1]));

    let streamAUpdated!: CameraDebugStream;
    await waitUntil(async () => {
      const dbResult = await pool.query<EventRow>(
        'SELECT track_id, event_type, detection_confidence, camera_id FROM events WHERE track_id = $1',
        [trackId],
      );
      if (Number(dbResult.rows[0]?.detection_confidence) !== 0.95) return false;
      streamAUpdated = await camerasService.getCameraDebugStream(seeded.cameraAId, seeded.actorId);
      return (streamAUpdated.detectionFrames?.length ?? 0) === 2;
    }, 'Camera A did not receive updated frame and Frigate update event');

    const updatedFrames = requireFrames(streamAUpdated);
    const frame1TimeMs = updatedFrames[1].frameTime;
    expect(updatedFrames[1].detections[0].box).toEqual([0.25, 0.35, 0.85, 0.6]);

    tracker.update(updatedFrames, frame1TimeMs);
    const trackedAfterMove = tracker.get(frame1TimeMs + 16, undefined, 0, frame1TimeMs + 16);
    expect(trackedAfterMove).toHaveLength(1);
    expect(trackedAfterMove[0].id).toBe(trackId);
    expect(trackedAfterMove[0].x).toBeCloseTo(bridgeOutput.normalizedBoxes[1].x, 4);
    expect(trackedAfterMove[0].y).toBeCloseTo(bridgeOutput.normalizedBoxes[1].y, 4);

    const streamBAfter = await camerasService.getCameraDebugStream(
      seeded.cameraBId,
      seeded.actorId,
    );
    expect(streamBAfter.detectionFrames).toEqual([]);
    expect(streamBAfter.detections).toEqual([]);
  });

  it('removes active detection on Frigate `end` and prunes expired LivePersonTracker tracks cleanly', async () => {
    const { camerasService, consumer: mqttConsumer } = createPipeline();
    const trackAId = `pda-end-a-${randomUUID()}`;
    const trackBId = `pda-keep-b-${randomUUID()}`;
    const t0Sec = (Date.now() - 250) / 1000;
    const t1Sec = (Date.now() - 100) / 1000;
    const boxA: [number, number, number, number] = [256, 144, 512, 576];
    const boxB: [number, number, number, number] = [192, 108, 576, 864];

    const bridgeOutput = runBridgeFramePayloads(
      pythonBin,
      [
        [
          CAMERA_A_SLUG,
          'end-frame-0',
          t0Sec,
          [
            {
              id: trackAId,
              label: 'person',
              score: 0.88,
              box: boxA,
              frame_time: t0Sec,
              start_time: t0Sec - 1,
              end_time: null,
              false_positive: false,
            },
          ],
          [],
          [],
        ],
        [
          CAMERA_B_SLUG,
          'keep-frame-0',
          t0Sec,
          [
            {
              id: trackBId,
              label: 'person',
              score: 0.9,
              box: boxB,
              frame_time: t0Sec,
              start_time: t0Sec - 1,
              end_time: null,
              false_positive: false,
            },
          ],
          [],
          [],
        ],
        [CAMERA_A_SLUG, 'end-frame-1', t1Sec, [], [], []],
      ],
      [{ boxXyxy: boxA, width: 1280, height: 720 }],
    );

    publisher = await connectMqttClient(brokerUrl);
    mqttConsumer.connect();
    await waitForMqttSubscription();

    await Promise.all([
      publishMqtt(
        publisher,
        MQTT_TOPIC_FRIGATE,
        buildFrigateEventPayload({
          type: 'new',
          id: trackAId,
          camera: CAMERA_A_SLUG,
          frameTimeSec: t0Sec,
          startTimeSec: t0Sec - 1,
          score: 0.88,
          box: boxA,
        }),
      ),
      publishMqtt(
        publisher,
        MQTT_TOPIC_FRIGATE,
        buildFrigateEventPayload({
          type: 'new',
          id: trackBId,
          camera: CAMERA_B_SLUG,
          frameTimeSec: t0Sec,
          startTimeSec: t0Sec - 1,
          score: 0.9,
          box: boxB,
        }),
      ),
      publishMqtt(publisher, MQTT_TOPIC_CAMERA_FRAMES, JSON.stringify(bridgeOutput.frames[0])),
      publishMqtt(publisher, MQTT_TOPIC_CAMERA_FRAMES, JSON.stringify(bridgeOutput.frames[1])),
    ]);

    let initialStreamA!: CameraDebugStream;
    await waitUntil(async () => {
      initialStreamA = await camerasService.getCameraDebugStream(seeded.cameraAId, seeded.actorId);
      const initialStreamB = await camerasService.getCameraDebugStream(
        seeded.cameraBId,
        seeded.actorId,
      );
      return (
        initialStreamA.detections.length === 1 &&
        (initialStreamA.detectionFrames?.length ?? 0) === 1 &&
        initialStreamB.detections.length === 1 &&
        (initialStreamB.detectionFrames?.length ?? 0) === 1
      );
    }, 'Camera A and Camera B did not become active before track end');

    const tracker = new LivePersonTracker();
    const t0Ms = initialStreamA.detectionFrames?.[0]?.frameTime ?? 0;
    tracker.update(initialStreamA.detectionFrames ?? [], t0Ms);
    expect(tracker.get(t0Ms)).toHaveLength(1);

    // Person exits Camera A: Frigate `end` event + empty bridge.py frame
    await publishMqtt(
      publisher,
      MQTT_TOPIC_FRIGATE,
      buildFrigateEventPayload({
        type: 'end',
        id: trackAId,
        camera: CAMERA_A_SLUG,
        frameTimeSec: t1Sec,
        startTimeSec: t0Sec - 1,
        score: 0.88,
        box: boxA,
      }),
    );
    await publishMqtt(publisher, MQTT_TOPIC_CAMERA_FRAMES, JSON.stringify(bridgeOutput.frames[2]));

    let endedStreamA!: CameraDebugStream;
    await waitUntil(async () => {
      endedStreamA = await camerasService.getCameraDebugStream(seeded.cameraAId, seeded.actorId);
      return (
        endedStreamA.detections.length === 0 &&
        (endedStreamA.detectionFrames?.length ?? 0) === 2 &&
        loggerContains(logSpy, 'Da cap nhat su kien theo vong doi Frigate track')
      );
    }, 'Camera A active detection did not clear after Frigate `end`');

    const streamBStillActive = await camerasService.getCameraDebugStream(
      seeded.cameraBId,
      seeded.actorId,
    );
    expect(streamBStillActive.detections).toHaveLength(1);
    expect(streamBStillActive.detectionFrames?.[0]?.detections[0]?.id).toBe(trackBId);

    // Feed empty frame into LivePersonTracker: still held within TRACK_HOLD_MS, then evicted past TRACK_HOLD_MS
    tracker.update(endedStreamA.detectionFrames ?? [], t0Ms + 150);
    expect(tracker.get(t0Ms + 200)).toHaveLength(1);

    const afterHoldFrame = { frameTime: t0Ms + TRACK_HOLD_MS + 10, detections: [] };
    tracker.update([afterHoldFrame], afterHoldFrame.frameTime);
    expect(tracker.get(afterHoldFrame.frameTime)).toEqual([]);

    // Also verify stream-stale expiry clears any lingering tracks after STREAM_STALE_MS
    tracker.clear();
    tracker.update(initialStreamA.detectionFrames ?? [], t0Ms);
    expect(tracker.get(t0Ms + STREAM_STALE_MS + 10)).toEqual([]);
  });

  it('expires FrigateDetectionTrackerService detections and FrigateFrameBuffer frames after TTL without an `end` event', async () => {
    const { camerasService, consumer: mqttConsumer } = createPipeline({
      CAMERA_DETECTION_TTL_MS: '450',
    });
    const trackId = `pda-ttl-${randomUUID()}`;
    const box: [number, number, number, number] = [384, 216, 768, 648];

    publisher = await connectMqttClient(brokerUrl);
    mqttConsumer.connect();
    await waitForMqttSubscription();

    // Frame timestamp 2100ms old: accepted inside FrigateFrameBuffer 3000ms window, expires ~900ms later
    const frameTimeSec = (Date.now() - 2_100) / 1000;
    const bridgeOutput = runBridgeFramePayloads(
      pythonBin,
      [
        [
          CAMERA_A_SLUG,
          'ttl-frame',
          frameTimeSec,
          [
            {
              id: trackId,
              label: 'person',
              score: 0.87,
              box,
              frame_time: frameTimeSec,
              start_time: frameTimeSec - 1,
              end_time: null,
              false_positive: false,
            },
          ],
          [],
          [],
        ],
      ],
      [{ boxXyxy: box, width: 1280, height: 720 }],
    );

    await publishMqtt(
      publisher,
      MQTT_TOPIC_FRIGATE,
      buildFrigateEventPayload({
        type: 'new',
        id: trackId,
        camera: CAMERA_A_SLUG,
        frameTimeSec,
        startTimeSec: frameTimeSec - 1,
        score: 0.87,
        box,
      }),
    );
    await publishMqtt(publisher, MQTT_TOPIC_CAMERA_FRAMES, JSON.stringify(bridgeOutput.frames[0]));

    let activeStream!: CameraDebugStream;
    await waitUntil(async () => {
      activeStream = await camerasService.getCameraDebugStream(seeded.cameraAId, seeded.actorId);
      return (
        activeStream.detections.length === 1 && (activeStream.detectionFrames?.length ?? 0) === 1
      );
    }, 'Camera A did not register TTL test frame and detection before expiration');

    const tracker = new LivePersonTracker();
    const frameTimeMs = activeStream.detectionFrames?.[0]?.frameTime ?? 0;
    tracker.update(activeStream.detectionFrames ?? [], frameTimeMs);
    expect(tracker.get(frameTimeMs)).toHaveLength(1);

    let expiredStream!: CameraDebugStream;
    await waitUntil(async () => {
      expiredStream = await camerasService.getCameraDebugStream(seeded.cameraAId, seeded.actorId);
      return (
        expiredStream.detections.length === 0 && (expiredStream.detectionFrames?.length ?? 0) === 0
      );
    }, 'Camera A detections and detectionFrames did not expire cleanly after TTL');

    expect(expiredStream.detections).toEqual([]);
    expect(expiredStream.detectionFrames).toEqual([]);
    expect(tracker.get(Date.now())).toEqual([]);
  });

  it('preserves canonicalTrackId from bridge.py TrackStabilizer and spatially re-associates track ID switches in LivePersonTracker', async () => {
    const { detectionTracker, camerasService, consumer: mqttConsumer } = createPipeline();
    const rawId1 = `pda-stab-1-${randomUUID()}`;
    const rawId2 = `pda-stab-2-${randomUUID()}`;
    const baseSec = (Date.now() - 400) / 1000;
    const box1: [number, number, number, number] = [320, 144, 640, 576];
    const box2: [number, number, number, number] = [384, 144, 704, 576];

    const bridgeOutput = runBridgeFramePayloads(
      pythonBin,
      [
        [
          CAMERA_A_SLUG,
          'stab-0',
          baseSec,
          [
            {
              id: rawId1,
              label: 'person',
              score: 0.9,
              box: box1,
              frame_time: baseSec,
              start_time: baseSec - 1,
              end_time: null,
              false_positive: false,
            },
          ],
          [],
          [],
        ],
        [CAMERA_A_SLUG, 'stab-1', baseSec + 0.1, [], [], []],
        [
          CAMERA_A_SLUG,
          'stab-2',
          baseSec + 0.2,
          [
            {
              id: rawId2,
              label: 'person',
              score: 0.89,
              box: box2,
              frame_time: baseSec + 0.2,
              start_time: baseSec + 0.2,
              end_time: null,
              false_positive: false,
            },
          ],
          [],
          [],
        ],
      ],
      [{ boxXyxy: box2, width: 1280, height: 720 }],
    );

    expect(bridgeOutput.frames[0]?.objects[0]?.canonicalTrackId).toBe(rawId1);
    expect(bridgeOutput.frames[2]?.objects[0]?.canonicalTrackId).toBe(rawId1);

    publisher = await connectMqttClient(brokerUrl);
    mqttConsumer.connect();
    await waitForMqttSubscription();

    for (const frame of bridgeOutput.frames) {
      await publishMqtt(publisher, MQTT_TOPIC_CAMERA_FRAMES, JSON.stringify(frame));
    }

    let streamA!: CameraDebugStream;
    await waitUntil(async () => {
      streamA = await camerasService.getCameraDebugStream(seeded.cameraAId, seeded.actorId);
      return (streamA.detectionFrames?.length ?? 0) === 3;
    }, 'Canonical track stabilization frames did not arrive in CamerasService');

    expect(detectionTracker.getCanonicalTrackId(CAMERA_A_SLUG, rawId2)).toBe(rawId1);

    const tracker = new LivePersonTracker();
    const frames = streamA.detectionFrames ?? [];
    tracker.update(frames.slice(0, 2), frames[1].frameTime);
    expect(tracker.get(frames[1].frameTime)[0]?.id).toBe(rawId1);

    tracker.update(frames.slice(2), frames[2].frameTime);
    const reassociated = tracker.get(
      frames[2].frameTime + 16,
      undefined,
      0,
      frames[2].frameTime + 16,
    );
    expect(reassociated).toHaveLength(1);
    expect(reassociated[0]?.id).toBe(rawId2);
    expect(reassociated[0]?.x).toBeCloseTo(bridgeOutput.normalizedBoxes[0].x, 2);
    expect(reassociated[0]?.y).toBeCloseTo(bridgeOutput.normalizedBoxes[0].y, 2);
  });
});
