import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import mqtt, { MqttClient } from 'mqtt';
import { Pool } from 'pg';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { EventsRepository } from '../../../src/events/events.repository';
import { MqttConsumerService } from '../../../src/ingestion/mqtt-consumer.service';
import { ZoneResultProducerService } from '../../../src/ingestion/zone-result-producer.service';
import { AiResultOutboxService } from '../../../src/ai-results/ai-result-outbox.service';
import { AiResultValidator } from '../../../src/ai-results/ai-result.validator';
import { AiResultsRepository } from '../../../src/ai-results/ai-results.repository';
import { AiResultsService } from '../../../src/ai-results/ai-results.service';
import { DatabaseService } from '../../../src/database/database.service';
import { FaceRecognitionCoordinatorService } from '../../../src/face-recognition/face-recognition-coordinator.service';
import { EventMediaRepository } from '../../../src/media/event-media.repository';
import { MediaService } from '../../../src/media/media.service';
import { FrigateDetectionTrackerService } from '../../../src/frigate/frigate-detection-tracker.service';
import { ZoneScheduleService } from '../../../src/zones/zone-schedule.service';
import { ZonesRepository } from '../../../src/zones/zones.repository';
import {
  IStorageService,
  PresignedUrlResult,
  UploadResult,
} from '../../../src/storage/storage.interface';

const MQTT_PORT = 1883;
const MQTT_TOPIC_FRIGATE = 'frigate/events';
const POSTGRES_PORT = 5432;
const ACCEPTANCE_TIMEOUT_MS = 3000;
const CONTAINER_STARTUP_TIMEOUT_MS = 120000;

interface EventCountRow {
  count: number;
}

interface IdRow {
  id: string;
}

interface PersistedEventRow {
  event_type: string;
  status: string;
  priority: string;
  source: string;
  track_id: string;
  dedup_key: string;
  confidence: string | null;
  detection_confidence: string;
  camera_id: string | null;
  detected_at: Date;
}

class UnusedStorageService implements IStorageService {
  download(_key: string): Promise<Buffer> {
    throw new Error('Unused in this test');
  }
  upload(_key: string, _body: Buffer, _contentType: string): Promise<UploadResult> {
    throw new Error('Storage không được gọi trong integration test US-08');
  }

  getPresignedUrl(_key: string, _expiresInSeconds?: number): Promise<PresignedUrlResult> {
    throw new Error('Storage không được gọi trong integration test US-08');
  }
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

async function seedTestCamera(pool: Pool): Promise<string> {
  const userResult = await pool.query<IdRow>(
    `INSERT INTO users (email, password_hash, full_name, role)
     VALUES ($1, $2, $3, $4)
     RETURNING id;`,
    ['us08@example.test', 'test-only-password-hash', 'US-08 Test User', 'ADMIN'],
  );
  const ownerUserId = userResult.rows[0]?.id;
  if (!ownerUserId) {
    throw new Error('Không tạo được user fixture cho US-08');
  }

  const deviceResult = await pool.query<IdRow>(
    `INSERT INTO devices (owner_user_id, name, device_type, status)
     VALUES ($1, $2, $3, $4)
     RETURNING id;`,
    [ownerUserId, 'US-08 Test Gateway', 'EDGE_GATEWAY', 'ONLINE'],
  );
  const deviceId = deviceResult.rows[0]?.id;
  if (!deviceId) {
    throw new Error('Không tạo được device fixture cho US-08');
  }

  const cameraResult = await pool.query<IdRow>(
    `INSERT INTO cameras (device_id, name, slug, rtsp_url)
     VALUES ($1, $2, $3, $4)
     RETURNING id;`,
    [deviceId, 'Phòng khách', 'cam_living_room', 'rtsp://mediamtx:8554/cam_living_room'],
  );
  const cameraId = cameraResult.rows[0]?.id;
  if (!cameraId) {
    throw new Error('Không tạo được camera fixture cho US-08');
  }

  return cameraId;
}

async function connectMqttClient(brokerUrl: string): Promise<MqttClient> {
  return await new Promise<MqttClient>((resolveConnection, rejectConnection) => {
    const client = mqtt.connect(brokerUrl, {
      clientId: `us08-publisher-${randomUUID()}`,
      reconnectPeriod: 0,
    });

    client.once('connect', () => resolveConnection(client));
    client.once('error', rejectConnection);
  });
}

async function publish(client: MqttClient, topic: string, payload: string): Promise<void> {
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
    if (await condition()) {
      return;
    }
    await delay(50);
  }

  throw new Error(failureMessage);
}

function loggerContains(spy: jest.SpyInstance, expectedMessage: string): boolean {
  return spy.mock.calls.some((call: unknown[]) =>
    call.some((value: unknown) => typeof value === 'string' && value.includes(expectedMessage)),
  );
}

describe('US-08 - Integration MQTT đến PostgreSQL', () => {
  let postgresContainer: StartedTestContainer;
  let mosquittoContainer: StartedTestContainer;
  let pool: Pool;
  let brokerUrl: string;
  let cameraId: string;
  let consumer: MqttConsumerService | null = null;
  let publisher: MqttClient | null = null;
  let logSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  jest.setTimeout(CONTAINER_STARTUP_TIMEOUT_MS);

  beforeAll(async () => {
    [postgresContainer, mosquittoContainer] = await Promise.all([
      new GenericContainer('postgres:16-alpine')
        .withEnvironment({
          POSTGRES_DB: 'camerai_test',
          POSTGRES_USER: 'camerai_test',
          POSTGRES_PASSWORD: 'camerai_test_password',
        })
        .withExposedPorts(POSTGRES_PORT)
        .withHealthCheck({
          test: ['CMD-SHELL', 'pg_isready -U camerai_test -d camerai_test'],
          interval: 1000,
          timeout: 3000,
          retries: 30,
        })
        // PostgreSQL khởi động một server tạm để init rồi restart sang server chính.
        // Chờ lần "ready" thứ hai để migration không rơi đúng lúc kết nối bị ngắt.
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
      database: 'camerai_test',
      user: 'camerai_test',
      password: 'camerai_test_password',
      max: 5,
    });
    brokerUrl = `mqtt://${mosquittoContainer.getHost()}:${mosquittoContainer.getMappedPort(MQTT_PORT)}`;

    await runMigrations(pool);
    cameraId = await seedTestCamera(pool);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE TABLE events CASCADE;');
    logSpy = jest.spyOn(Logger.prototype, 'log');
    warnSpy = jest.spyOn(Logger.prototype, 'warn');
  });

  afterEach(async () => {
    consumer?.disconnect();
    consumer = null;

    if (publisher) {
      await closeMqttClient(publisher);
      publisher = null;
    }

    logSpy?.mockRestore();
    warnSpy?.mockRestore();
  });

  afterAll(async () => {
    await pool?.end();

    const stopContainers: Promise<unknown>[] = [];
    if (postgresContainer) {
      stopContainers.push(postgresContainer.stop());
    }
    if (mosquittoContainer) {
      stopContainers.push(mosquittoContainer.stop());
    }
    await Promise.all(stopContainers);
  });

  function startConsumer(): void {
    const configService = new ConfigService({
      MQTT_URL: brokerUrl,
      MQTT_CLIENT_ID: `us08-consumer-${randomUUID()}`,
      MQTT_TOPIC_FRIGATE,
    });
    const eventsRepository = new EventsRepository(pool);
    const eventMediaRepository = new EventMediaRepository(pool);
    const mediaService = new MediaService(
      configService,
      eventMediaRepository,
      new UnusedStorageService(),
    );
    const detectionTracker = new FrigateDetectionTrackerService(configService);

    consumer = new MqttConsumerService(
      configService,
      eventsRepository,
      eventMediaRepository,
      mediaService,
      detectionTracker,
      new ZoneResultProducerService({ submit: jest.fn() } as unknown as AiResultsService),
    );
    consumer.connect();
  }

  async function waitForSubscription(): Promise<void> {
    await waitUntil(
      () => loggerContains(logSpy, 'Da subscribe cac topic MQTT.'),
      `Consumer không subscribe topic ${MQTT_TOPIC_FRIGATE} trong ${ACCEPTANCE_TIMEOUT_MS} ms`,
    );
  }

  async function countEventsByTrackId(trackId: string): Promise<number> {
    const result = await pool.query<EventCountRow>(
      `SELECT COUNT(*)::int AS count
       FROM events
       WHERE track_id = $1;`,
      [trackId],
    );
    return result.rows[0]?.count ?? 0;
  }

  it('tạo đúng một bản ghi trong vòng 3 giây khi publish message Frigate hợp lệ', async () => {
    // Arrange
    const trackId = `us08-track-${randomUUID()}`;
    const frameTime = Date.now() / 1000;
    const payload = JSON.stringify({
      type: 'new',
      after: {
        id: trackId,
        camera: 'cam_living_room',
        frame_time: frameTime,
        label: 'person',
        score: 0.84,
        current_zones: [],
        has_snapshot: false,
        has_clip: false,
      },
    });

    publisher = await connectMqttClient(brokerUrl);
    startConsumer();
    await waitForSubscription();

    // Act
    const publishedAt = Date.now();
    await publish(publisher, MQTT_TOPIC_FRIGATE, payload);
    await waitUntil(
      async () => (await countEventsByTrackId(trackId)) === 1,
      `Không tìm thấy event ${trackId} trong ${ACCEPTANCE_TIMEOUT_MS} ms`,
    );

    // Assert
    expect(Date.now() - publishedAt).toBeLessThan(ACCEPTANCE_TIMEOUT_MS);

    await publish(publisher, MQTT_TOPIC_FRIGATE, payload);
    await waitUntil(
      () => loggerContains(logSpy, 'Da cap nhat su kien theo vong doi Frigate track'),
      'Consumer không ghi nhận việc khử trùng lặp',
    );

    const result = await pool.query<PersistedEventRow>(
      `SELECT event_type,
              status,
              priority,
              source,
              track_id,
              dedup_key,
              confidence,
              detection_confidence,
              camera_id,
              detected_at
       FROM events
       WHERE track_id = $1
       LIMIT 2;`,
      [trackId],
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      event_type: 'PERSON_DETECTED',
      status: 'DETECTED',
      priority: 'P3',
      source: 'FRIGATE',
      track_id: trackId,
      camera_id: cameraId,
    });
    expect(result.rows[0]?.dedup_key).toBe(`frigate:cam_living_room:${trackId}`);
    expect(result.rows[0]?.confidence).toBeNull();
    expect(Number(result.rows[0]?.detection_confidence)).toBe(0.84);
    expect(result.rows[0]?.detected_at.getTime()).toBeCloseTo(frameTime * 1000, 0);
  });

  it('giữ một bản ghi trong suốt vòng đời new-update-end qua ranh giới 10 giây', async () => {
    const trackId = `us08-lifecycle-${randomUUID()}`;
    const startTime = Math.floor(Date.now() / 10_000) * 10 + 9.5;
    publisher = await connectMqttClient(brokerUrl);
    startConsumer();
    await waitForSubscription();

    const createPayload = (
      type: 'new' | 'update' | 'end',
      offsetSeconds: number,
      score: number,
    ): string =>
      JSON.stringify({
        type,
        after: {
          id: trackId,
          camera: 'cam_living_room',
          frame_time: startTime + offsetSeconds,
          start_time: startTime,
          end_time: type === 'end' ? startTime + offsetSeconds : null,
          label: 'person',
          score,
          current_zones: [],
          has_snapshot: false,
          has_clip: false,
        },
      });

    await publish(publisher, MQTT_TOPIC_FRIGATE, createPayload('new', 0, 0.7));
    await publish(publisher, MQTT_TOPIC_FRIGATE, createPayload('update', 1, 0.9));
    await publish(publisher, MQTT_TOPIC_FRIGATE, createPayload('end', 12, 0.8));

    await waitUntil(async () => {
      const queryResult = await pool.query<{ detection_confidence: string }>(
        'SELECT detection_confidence FROM events WHERE track_id = $1;',
        [trackId],
      );
      return Number(queryResult.rows[0]?.detection_confidence) === 0.9;
    }, 'Event khong duoc cap nhat detection confidence lon nhat');

    expect(await countEventsByTrackId(trackId)).toBe(1);
    const result = await pool.query<PersistedEventRow>(
      `SELECT event_type,
              status,
              priority,
              source,
              track_id,
              dedup_key,
              confidence,
              detection_confidence,
              camera_id,
              detected_at
       FROM events
       WHERE track_id = $1;`,
      [trackId],
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.dedup_key).toBe(`frigate:cam_living_room:${trackId}`);
    expect(result.rows[0]?.confidence).toBeNull();
    expect(Number(result.rows[0]?.detection_confidence)).toBe(0.9);
  });

  it('không ghi message lỗi và consumer vẫn xử lý message hợp lệ tiếp theo', async () => {
    // Arrange
    const recoveryTrackId = `us08-recovery-${randomUUID()}`;
    publisher = await connectMqttClient(brokerUrl);
    startConsumer();
    await waitForSubscription();

    const countBefore = await pool.query<EventCountRow>(
      'SELECT COUNT(*)::int AS count FROM events;',
    );

    // Act
    await publish(publisher, MQTT_TOPIC_FRIGATE, '{"type":"new","after":');
    await waitUntil(
      () => loggerContains(warnSpy, 'Dead-letter: Message MQTT'),
      'Consumer không ghi dead-letter log cho message sai định dạng',
    );

    // Assert
    const countAfterInvalid = await pool.query<EventCountRow>(
      'SELECT COUNT(*)::int AS count FROM events;',
    );
    expect(countAfterInvalid.rows[0]?.count).toBe(countBefore.rows[0]?.count);

    const recoveryPayload = JSON.stringify({
      type: 'new',
      after: {
        id: recoveryTrackId,
        camera: 'cam_living_room',
        frame_time: Date.now() / 1000,
        label: 'person',
        score: 0.91,
        current_zones: [],
        has_snapshot: false,
        has_clip: false,
      },
    });

    await publish(publisher, MQTT_TOPIC_FRIGATE, recoveryPayload);
    await waitUntil(
      async () => (await countEventsByTrackId(recoveryTrackId)) === 1,
      'Consumer không xử lý message hợp lệ sau message lỗi',
    );
    expect(await countEventsByTrackId(recoveryTrackId)).toBe(1);
  });

  describe('M4 Restricted Zone & waitForFrameMs integration', () => {
    interface RestrictedEventRow {
      id: string;
      event_type: string;
      status: string;
      priority: string;
      zone_id: string | null;
      zone_name: string | null;
      ai_label: string | null;
      confidence: string | null;
      aggregate_version: string;
    }

    interface ReceiptRow {
      module: string;
      observation_id: string;
      status: string;
      payload: {
        results?: Array<{
          label?: string;
          metadata?: Record<string, unknown>;
        }>;
      };
    }

    afterEach(async () => {
      await pool.query('DELETE FROM zones WHERE camera_id = $1;', [cameraId]);
      await pool.query('DELETE FROM frigate_config_sync_jobs WHERE camera_id = $1;', [cameraId]);
      await pool.query('DELETE FROM camera_frigate_settings WHERE camera_id = $1;', [cameraId]);
    });

    async function markCameraZoneConfigSynced(targetCameraId: string): Promise<number> {
      const result = await pool.query<{ applied_version: number }>(
        `UPDATE camera_frigate_settings
         SET sync_status = 'SYNCED',
             applied_version = config_version
         WHERE camera_id = $1
         RETURNING applied_version;`,
        [targetCameraId],
      );
      const appliedVersion = result.rows[0]?.applied_version;
      if (!appliedVersion) {
        throw new Error(`Không đồng bộ được camera_frigate_settings cho ${targetCameraId}`);
      }
      return appliedVersion;
    }

    function startZoneAwareConsumer(): {
      aiSubmitSpy: jest.SpyInstance;
      resolveContinuationSpy: jest.Mock;
    } {
      const configService = new ConfigService({
        MQTT_URL: brokerUrl,
        MQTT_CLIENT_ID: `us08-zone-consumer-${randomUUID()}`,
        MQTT_TOPIC_FRIGATE,
        AI_RESULT_MAX_ITEMS: '20',
        AI_RESULT_MAX_METADATA_BYTES: '16384',
        AI_RESULT_MAX_METADATA_DEPTH: '5',
        AI_RESULT_MAX_FUTURE_SECONDS: '300',
      });
      const eventsRepository = new EventsRepository(pool);
      const eventMediaRepository = new EventMediaRepository(pool);
      const mediaService = new MediaService(
        configService,
        eventMediaRepository,
        new UnusedStorageService(),
      );
      const detectionTracker = new FrigateDetectionTrackerService(configService);
      const aiResultsService = new AiResultsService(
        new AiResultValidator(configService),
        new AiResultsRepository(new DatabaseService(pool)),
        {
          dispatchAvailable: jest.fn().mockResolvedValue(undefined),
        } as unknown as AiResultOutboxService,
      );
      const aiSubmitSpy = jest.spyOn(aiResultsService, 'submit');
      const zoneResultProducer = new ZoneResultProducerService(aiResultsService);
      const zoneScheduleService = new ZoneScheduleService();
      const resolveContinuationSpy = jest.fn().mockResolvedValue(null);
      const faceCoordinator = {
        resolveContinuationDedupKey: resolveContinuationSpy,
        handleTrackEvent: jest.fn().mockResolvedValue(undefined),
      } as unknown as FaceRecognitionCoordinatorService;

      consumer = new MqttConsumerService(
        configService,
        eventsRepository,
        eventMediaRepository,
        mediaService,
        detectionTracker,
        zoneResultProducer,
        undefined,
        zoneScheduleService,
        undefined,
        undefined,
        undefined,
        undefined,
        faceCoordinator,
      );
      consumer.connect();

      return { aiSubmitSpy, resolveContinuationSpy };
    }

    function computeOutsideScheduleWindow(
      observedAt: Date,
      timezone: string,
    ): { activeFrom: string; activeTo: string } {
      const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: timezone,
        hour: '2-digit',
        hourCycle: 'h23',
      }).formatToParts(observedAt);
      const currentHour = Number(parts.find((part) => part.type === 'hour')?.value ?? 0);
      const startHour = (currentHour + 2) % 24;
      const endHour = (currentHour + 3) % 24;
      return {
        activeFrom: `${String(startHour).padStart(2, '0')}:00`,
        activeTo: `${String(endHour).padStart(2, '0')}:00`,
      };
    }

    it('resolves RESTRICTED_ZONE P1 and waitForFrameMs = 0 against real zones + events DB when entering an active RESTRICTED zone', async () => {
      const zonesRepo = new ZonesRepository(pool);
      const { zone, version } = await zonesRepo.create(cameraId, {
        name: 'Khu vực cấm ban công',
        slug: 'restricted_balcony',
        zoneType: 'RESTRICTED',
        polygon: [
          [0.1, 0.1],
          [0.5, 0.1],
          [0.5, 0.5],
        ],
        minDwellSeconds: 2,
        activeFrom: null,
        activeTo: null,
        isEnabled: true,
      });
      const appliedVersion = await markCameraZoneConfigSynced(cameraId);
      expect(appliedVersion).toBe(version);

      publisher = await connectMqttClient(brokerUrl);
      const { aiSubmitSpy, resolveContinuationSpy } = startZoneAwareConsumer();
      await waitForSubscription();

      const trackId = `m4-restricted-${randomUUID()}`;
      const frameTime = Math.floor(Date.now() / 1000);
      const payload = JSON.stringify({
        type: 'new',
        after: {
          id: trackId,
          camera: 'cam_living_room',
          frame_time: frameTime,
          label: 'person',
          score: 0.91,
          current_zones: ['restricted_balcony'],
          has_snapshot: false,
          has_clip: false,
        },
      });

      await publish(publisher, MQTT_TOPIC_FRIGATE, payload);
      await waitUntil(async () => {
        const res = await pool.query<{ ai_label: string | null }>(
          'SELECT ai_label FROM events WHERE track_id = $1;',
          [trackId],
        );
        return res.rows[0]?.ai_label === 'RESTRICTED_ZONE';
      }, 'Không ghi nhận RESTRICTED_ZONE từ M4_ZONE receipt');

      const eventResult = await pool.query<RestrictedEventRow>(
        `SELECT id, event_type, status, priority, zone_id, zone_name,
                ai_label, confidence, aggregate_version
         FROM events
         WHERE track_id = $1
         LIMIT 1;`,
        [trackId],
      );
      expect(eventResult.rows).toHaveLength(1);
      const eventRow = eventResult.rows[0];
      expect(eventRow).toMatchObject({
        event_type: 'RESTRICTED_ZONE',
        priority: 'P1',
        zone_id: zone.id,
        zone_name: 'Khu vực cấm ban công',
        ai_label: 'RESTRICTED_ZONE',
      });
      expect(Number(eventRow?.confidence)).toBe(0.91);
      expect(Number(eventRow?.aggregate_version)).toBe(1);

      const receiptResult = await pool.query<ReceiptRow>(
        `SELECT module, observation_id, status, payload
         FROM event_ai_result_receipts
         WHERE event_id = $1;`,
        [eventRow?.id],
      );
      expect(receiptResult.rows).toHaveLength(1);
      expect(receiptResult.rows[0]).toMatchObject({
        module: 'M4_ZONE',
        observation_id: `zone:${zone.id}`,
        status: 'PROCESSED',
      });
      expect(receiptResult.rows[0]?.payload.results?.[0]).toMatchObject({
        label: 'RESTRICTED_ZONE',
        metadata: expect.objectContaining({
          zoneId: zone.id,
          zoneConfigVersion: appliedVersion,
          dwellEvidence: 'FRIGATE_CURRENT_ZONE_LOITERING',
        }),
      });

      expect(resolveContinuationSpy).toHaveBeenCalledTimes(1);
      expect(resolveContinuationSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: trackId }),
        expect.objectContaining({ id: cameraId }),
        0,
      );
      expect(aiSubmitSpy).toHaveBeenCalledTimes(1);
      expect(aiSubmitSpy).toHaveBeenCalledWith(
        eventRow?.id,
        expect.objectContaining({
          module: 'M4_ZONE',
          revision: 1,
        }),
      );
    });

    it('does not force RESTRICTED_ZONE P1 or waitForFrameMs = 0 for REST_AREA or outside-schedule RESTRICTED zones', async () => {
      const zonesRepo = new ZonesRepository(pool);
      const frameTime = Math.floor(Date.now() / 1000);
      const outsideWindow = computeOutsideScheduleWindow(
        new Date(frameTime * 1000),
        'Asia/Ho_Chi_Minh',
      );

      await zonesRepo.create(cameraId, {
        name: 'Ghế nghỉ phòng khách',
        slug: 'rest_sofa',
        zoneType: 'REST_AREA',
        polygon: [
          [0.2, 0.2],
          [0.4, 0.2],
          [0.4, 0.4],
        ],
        minDwellSeconds: 2,
        activeFrom: null,
        activeTo: null,
        isEnabled: true,
      });
      await zonesRepo.create(cameraId, {
        name: 'Vùng cấm ngoài giờ',
        slug: 'restricted_off_hours',
        zoneType: 'RESTRICTED',
        polygon: [
          [0.6, 0.6],
          [0.8, 0.6],
          [0.8, 0.8],
        ],
        minDwellSeconds: 2,
        activeFrom: outsideWindow.activeFrom,
        activeTo: outsideWindow.activeTo,
        isEnabled: true,
      });
      await markCameraZoneConfigSynced(cameraId);

      publisher = await connectMqttClient(brokerUrl);
      const { aiSubmitSpy, resolveContinuationSpy } = startZoneAwareConsumer();
      await waitForSubscription();

      const restTrackId = `m4-rest-${randomUUID()}`;
      const offHoursTrackId = `m4-offhours-${randomUUID()}`;

      await publish(
        publisher,
        MQTT_TOPIC_FRIGATE,
        JSON.stringify({
          type: 'new',
          after: {
            id: restTrackId,
            camera: 'cam_living_room',
            frame_time: frameTime,
            label: 'person',
            score: 0.86,
            current_zones: ['rest_sofa'],
            has_snapshot: false,
            has_clip: false,
          },
        }),
      );
      await publish(
        publisher,
        MQTT_TOPIC_FRIGATE,
        JSON.stringify({
          type: 'new',
          after: {
            id: offHoursTrackId,
            camera: 'cam_living_room',
            frame_time: frameTime,
            label: 'person',
            score: 0.88,
            current_zones: ['restricted_off_hours'],
            has_snapshot: false,
            has_clip: false,
          },
        }),
      );

      await waitUntil(
        async () =>
          (await countEventsByTrackId(restTrackId)) === 1 &&
          (await countEventsByTrackId(offHoursTrackId)) === 1,
        'Không tạo đủ event cho REST_AREA và zone ngoài lịch',
      );

      const rowsResult = await pool.query<RestrictedEventRow>(
        `SELECT id, event_type, status, priority, zone_id, zone_name,
                ai_label, confidence, aggregate_version
         FROM events
         WHERE track_id = ANY($1::text[])
         ORDER BY created_at ASC;`,
        [[restTrackId, offHoursTrackId]],
      );
      expect(rowsResult.rows).toHaveLength(2);
      for (const row of rowsResult.rows) {
        expect(row).toMatchObject({
          event_type: 'PERSON_DETECTED',
          priority: 'P3',
          zone_id: null,
          ai_label: null,
        });
      }

      const receiptsCount = await pool.query<EventCountRow>(
        'SELECT COUNT(*)::int AS count FROM event_ai_result_receipts;',
      );
      expect(receiptsCount.rows[0]?.count).toBe(0);
      expect(aiSubmitSpy).not.toHaveBeenCalled();

      expect(resolveContinuationSpy).toHaveBeenCalledTimes(2);
      expect(resolveContinuationSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ id: restTrackId }),
        expect.objectContaining({ id: cameraId }),
        1000,
      );
      expect(resolveContinuationSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ id: offHoursTrackId }),
        expect.objectContaining({ id: cameraId }),
        1000,
      );
    });
  });
});
