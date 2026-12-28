import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { Pool } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { AiResultOutboxService } from '../../../src/ai-results/ai-result-outbox.service';
import { AiResultValidator } from '../../../src/ai-results/ai-result.validator';
import { AiResultsRepository } from '../../../src/ai-results/ai-results.repository';
import { AiResultsService } from '../../../src/ai-results/ai-results.service';
import { CamerasRepository } from '../../../src/cameras/cameras.repository';
import { DatabaseService } from '../../../src/database/database.service';
import { EscalationEngineService } from '../../../src/escalation/escalation-engine.service';
import { EscalationRepository } from '../../../src/escalation/escalation.repository';
import { EscalationRulesRepository } from '../../../src/escalation-rules/escalation-rules.repository';
import { EventsRepository } from '../../../src/events/events.repository';
import { EventsService } from '../../../src/events/events.service';
import { PoseInferenceAdapter } from '../../../src/fall-detection/adapter/pose-inference.adapter';
import { PoseFrameConsumer } from '../../../src/fall-detection/consumer/pose-frame.consumer';
import { FallIncidentCoordinator } from '../../../src/fall-detection/coordinator/fall-incident.coordinator';
import { RestAreaEvaluator } from '../../../src/fall-detection/evaluator/rest-area.evaluator';
import { FallIncidentRepository } from '../../../src/fall-detection/repository/fall-incident.repository';
import { EventMediaRepository } from '../../../src/media/event-media.repository';
import { MediaService } from '../../../src/media/media.service';
import { MinioStorageService } from '../../../src/storage/minio-storage.service';
import { ZonesRepository } from '../../../src/zones/zones.repository';

interface RecordedAiCall {
  trackId: string;
  cameraSlug: string;
  sourceSessionId: string;
  frameId: string;
  frameTimestamp: string;
  inRestArea: string;
}

function parseMultipartFields(
  raw: Buffer,
  contentType: string | undefined,
): Record<string, string> {
  const match = contentType?.match(/boundary=([^\s;]+)/i);
  if (!match) return {};
  const boundary = match[1].replace(/^"|"$/g, '');
  const parts = raw.toString('latin1').split(`--${boundary}`);
  const fields: Record<string, string> = {};
  for (const part of parts) {
    const headerEnd = part.indexOf('\r\n\r\n');
    if (headerEnd === -1) continue;
    const headers = part.slice(0, headerEnd);
    if (headers.includes('filename=')) continue;
    const nameMatch = headers.match(/name="([^"]+)"/);
    if (!nameMatch) continue;
    fields[nameMatch[1]] = part.slice(headerEnd + 4).replace(/\r\n$/, '');
  }
  return fields;
}

describe('IT-FALL-003 M2a REST_AREA, multi-track/multi-session, and fail-safe paths (PostgreSQL 16 + MinIO)', () => {
  jest.setTimeout(120_000);

  const containers: StartedTestContainer[] = [];
  let pool: Pool;
  let server: Server;
  let s3: S3Client;
  let outbox: AiResultOutboxService;
  let coordinator: FallIncidentCoordinator;
  let consumer: PoseFrameConsumer;

  let cameraOwner: string;
  let cameraId: string;
  let restAreaZoneId: string;
  const cameraSlug = 'fall_paths_qa';

  const jpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCVAJb/2Q==',
    'base64',
  );

  let recordedAiCalls: RecordedAiCall[] = [];
  let aiResponder: (fields: RecordedAiCall) => { status: number; body: Record<string, unknown> };

  beforeAll(async () => {
    const postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'fall_paths_test',
        POSTGRES_USER: 'qa',
        POSTGRES_PASSWORD: 'qa-test-only',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start();
    containers.push(postgres);

    pool = new Pool({
      host: postgres.getHost(),
      port: postgres.getMappedPort(5432),
      database: 'fall_paths_test',
      user: 'qa',
      password: 'qa-test-only',
    });

    const migrationsDir = resolve(__dirname, '../../../../../db/migrations');
    for (const file of (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort()) {
      await pool.query(await readFile(resolve(migrationsDir, file), 'utf8'));
    }

    const minio = await new GenericContainer('pgsty/silo:RELEASE.2026-12-16T00-00-00Z')
      .withEnvironment({
        MINIO_ROOT_USER: 'fall-paths',
        MINIO_ROOT_PASSWORD: 'fall-paths-password',
      })
      .withCommand(['server', '/data'])
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000))
      .start();
    containers.push(minio);

    const minioEndpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
    s3 = new S3Client({
      endpoint: minioEndpoint,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: 'fall-paths', secretAccessKey: 'fall-paths-password' },
    });
    await s3.send(new CreateBucketCommand({ Bucket: 'fall-paths-evidence' }));

    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        const fields = parseMultipartFields(Buffer.concat(chunks), req.headers['content-type']);
        const call: RecordedAiCall = {
          trackId: fields.trackId ?? '',
          cameraSlug: fields.cameraSlug ?? '',
          sourceSessionId: fields.sourceSessionId ?? '',
          frameId: fields.frameId ?? '',
          frameTimestamp: fields.frameTimestamp ?? '',
          inRestArea: fields.inRestArea ?? '',
        };
        recordedAiCalls.push(call);
        const reply = aiResponder(call);
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));

    const config = new ConfigService({
      M2A_ENABLED: 'true',
      FALL_IMMOBILITY_SECONDS: 3,
      FALL_RECOVERY_ANGLE_DEG: 60,
      FALL_CENTER_DROP_RATIO: 0.2,
      POSE_MAX_STALE_FRAME_SECONDS: 2,
      AI_SERVICE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      MINIO_ENDPOINT: minioEndpoint,
      MINIO_ROOT_USER: 'fall-paths',
      MINIO_ROOT_PASSWORD: 'fall-paths-password',
      STORAGE_BUCKET: 'fall-paths-evidence',
      STORAGE_PROVIDER: 'minio',
      AI_RESULT_MAX_ITEMS: '20',
      AI_RESULT_MAX_METADATA_BYTES: '16384',
      AI_RESULT_MAX_METADATA_DEPTH: '5',
      AI_RESULT_MAX_FUTURE_SECONDS: '300',
      AI_RESULT_OUTBOX_POLL_MS: '1000',
      AI_RESULT_OUTBOX_LEASE_SECONDS: '30',
      AI_RESULT_OUTBOX_RETRY_SECONDS: '1',
    });

    const storage = new MinioStorageService(config);
    const media = new MediaService(config, new EventMediaRepository(pool), storage);
    const eventsRepository = new EventsRepository(pool);
    const engine = new EscalationEngineService(
      new EscalationRepository(pool),
      new EscalationRulesRepository(pool),
    );
    const events = new EventsService(eventsRepository, media, engine, storage, {
      issueTokenPair: () => {
        throw new Error('Unused');
      },
      verifyRefreshToken: () => {
        throw new Error('Unused');
      },
      verifyAccessToken: () => ({
        sub: randomUUID(),
        email: 'qa@example.invalid',
        role: 'ADMIN',
        tokenType: 'access',
        jti: randomUUID(),
      }),
    });

    const results = new AiResultsRepository(new DatabaseService(pool));
    outbox = new AiResultOutboxService(config, results, eventsRepository, events, engine);
    const ai = new AiResultsService(new AiResultValidator(config), results, outbox);
    const repository = new FallIncidentRepository(pool);
    coordinator = new FallIncidentCoordinator(
      config,
      new RestAreaEvaluator(new ZonesRepository(pool)),
      new PoseInferenceAdapter(config),
      repository,
      ai,
      media,
    );
    consumer = new PoseFrameConsumer(config, new CamerasRepository(pool), coordinator);

    cameraOwner = randomUUID();
    const deviceId = randomUUID();
    cameraId = randomUUID();
    await pool.query(
      "INSERT INTO users(id, email, full_name, role, password_hash) VALUES ($1, 'fall-paths@example.invalid', 'Fall Paths QA', 'ADMIN', 'unused')",
      [cameraOwner],
    );
    await pool.query(
      "INSERT INTO devices(id, owner_user_id, name, status) VALUES ($1, $2, 'Fall Paths GW', 'ONLINE')",
      [deviceId, cameraOwner],
    );
    await pool.query(
      "INSERT INTO cameras(id, device_id, name, slug, rtsp_url) VALUES ($1, $2, 'Bedroom', $3, 'rtsp://127.0.0.1/qa')",
      [cameraId, deviceId, cameraSlug],
    );

    const restZone = await pool.query<{ id: string }>(
      `INSERT INTO zones(camera_id, name, slug, zone_type, polygon, is_enabled)
       VALUES ($1, 'Bed Rest Area', 'bed_rest_area', 'REST_AREA', $2::jsonb, true)
       RETURNING id`,
      [
        cameraId,
        JSON.stringify([
          [0.0, 0.0],
          [0.4, 0.0],
          [0.4, 0.4],
          [0.0, 0.4],
        ]),
      ],
    );
    restAreaZoneId = restZone.rows[0].id;

    // A RESTRICTED zone covering track-floor must NOT suppress fall detection
    await pool.query(
      `INSERT INTO zones(camera_id, name, slug, zone_type, polygon, is_enabled)
       VALUES ($1, 'Restricted Floor', 'restricted_floor', 'RESTRICTED', $2::jsonb, true)`,
      [
        cameraId,
        JSON.stringify([
          [0.5, 0.5],
          [0.95, 0.5],
          [0.95, 0.95],
          [0.5, 0.95],
        ]),
      ],
    );
  });

  afterAll(async () => {
    consumer?.onModuleDestroy();
    if (server) await new Promise<void>((done) => server.close(() => done()));
    s3?.destroy();
    await pool?.end();
    for (const container of containers.reverse()) await container.stop();
  });

  beforeEach(async () => {
    recordedAiCalls = [];
    await pool.query('UPDATE zones SET is_enabled = true WHERE id = $1', [restAreaZoneId]);
    await pool.query('UPDATE cameras SET is_enabled = true WHERE id = $1', [cameraId]);
    await pool.query('DELETE FROM household_ai_module_settings WHERE owner_user_id = $1', [
      cameraOwner,
    ]);
    await pool.query(
      'TRUNCATE event_ai_result_receipts, outbox_messages, notifications, event_status_history, event_media, fall_incidents, events CASCADE',
    );
  });

  function packEnvelope(params: {
    frameId: string;
    sourceSessionId: string;
    frameTimestampSec: number;
    persons: Array<{
      trackId: string;
      observedAt: number;
      boundingBox: { x: number; y: number; width: number; height: number };
    }>;
  }): Buffer {
    const header = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        cameraSlug,
        sourceSessionId: params.sourceSessionId,
        frameId: params.frameId,
        frameTimestamp: params.frameTimestampSec,
        frameWidth: 640,
        frameHeight: 480,
        persons: params.persons,
      }),
    );
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    return Buffer.concat([length, header, jpeg]);
  }

  function confirmedResponseFor(call: RecordedAiCall, episodeId = randomUUID()) {
    const observedMs = Date.parse(call.frameTimestamp);
    return {
      trackId: call.trackId,
      cameraSlug: call.cameraSlug,
      sourceSessionId: call.sourceSessionId,
      frameId: call.frameId,
      observedAt: call.frameTimestamp,
      poseAvailable: true,
      state: 'CONFIRMED',
      reason: 'IMMOBILE_CONFIRMED',
      episodeId,
      candidateStartedAt: new Date(observedMs - 3500).toISOString(),
      confirmedAt: call.frameTimestamp,
      processedAt: call.frameTimestamp,
      modelVersion: 'c4-fall-paths-v1',
      thresholdSeconds: 3,
      immobileSeconds: 3.5,
      torsoAngleDeg: 15,
      confidence: 0.94,
      error: null,
    };
  }

  async function drainOutbox(): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
      await outbox.dispatchAvailable();
      const pending = await pool.query(
        "SELECT id FROM outbox_messages WHERE status <> 'PROCESSED'",
      );
      if (pending.rows.length === 0) return;
      await new Promise((done) => setTimeout(done, 15));
    }
    throw new Error('Outbox did not drain');
  }

  it('IT-FALL-003 suppresses track inside enabled REST_AREA while confirming concurrent track outside REST_AREA, and lifts suppression when REST_AREA is disabled', async () => {
    const floorEpisodeId = randomUUID();
    const bedEpisodeId = randomUUID();

    aiResponder = (call) => ({
      status: 200,
      // Even if AI unexpectedly returned CONFIRMED while inRestArea=true, Coordinator enforces !inRestArea
      body: confirmedResponseFor(
        call,
        call.trackId === 'track-floor' ? floorEpisodeId : bedEpisodeId,
      ),
    });

    const nowSec = Date.now() / 1000;
    const envelope = packEnvelope({
      frameId: randomUUID(),
      sourceSessionId: 'session-multi-1',
      frameTimestampSec: nowSec,
      persons: [
        {
          trackId: 'track-bed',
          observedAt: nowSec,
          // Center (0.15, 0.15) is inside Bed Rest Area [0..0.4, 0..0.4]
          boundingBox: { x: 0.1, y: 0.1, width: 0.1, height: 0.1 },
        },
        {
          trackId: 'track-floor',
          observedAt: nowSec,
          // Center (0.7, 0.7) is outside REST_AREA (inside RESTRICTED zone, which must NOT suppress)
          boundingBox: { x: 0.6, y: 0.6, width: 0.2, height: 0.2 },
        },
      ],
    });

    await consumer.handlePoseFrame(envelope);
    await drainOutbox();

    expect(recordedAiCalls).toHaveLength(2);
    expect(recordedAiCalls.find((c) => c.trackId === 'track-bed')?.inRestArea).toBe('true');
    expect(recordedAiCalls.find((c) => c.trackId === 'track-floor')?.inRestArea).toBe('false');

    const incidents = (
      await pool.query<{ track_id: string; episode_id: string; delivery_status: string }>(
        'SELECT track_id, episode_id, delivery_status FROM fall_incidents ORDER BY created_at ASC',
      )
    ).rows;
    expect(incidents).toEqual([
      {
        track_id: 'track-floor',
        episode_id: floorEpisodeId,
        delivery_status: 'APPLIED',
      },
    ]);

    // Disable REST_AREA in PostgreSQL -> track-bed is no longer suppressed and creates its own incident
    await pool.query('UPDATE zones SET is_enabled = false WHERE id = $1', [restAreaZoneId]);
    recordedAiCalls = [];
    const secondSec = Date.now() / 1000;
    await consumer.handlePoseFrame(
      packEnvelope({
        frameId: randomUUID(),
        sourceSessionId: 'session-multi-2',
        frameTimestampSec: secondSec,
        persons: [
          {
            trackId: 'track-bed',
            observedAt: secondSec,
            boundingBox: { x: 0.1, y: 0.1, width: 0.1, height: 0.1 },
          },
        ],
      }),
    );
    await drainOutbox();

    expect(recordedAiCalls).toHaveLength(1);
    expect(recordedAiCalls[0].inRestArea).toBe('false');
    const allIncidents = (
      await pool.query<{ track_id: string; source_session_id: string; episode_id: string }>(
        'SELECT track_id, source_session_id, episode_id FROM fall_incidents ORDER BY created_at ASC',
      )
    ).rows;
    expect(allIncidents).toEqual([
      { track_id: 'track-floor', source_session_id: 'session-multi-1', episode_id: floorEpisodeId },
      { track_id: 'track-bed', source_session_id: 'session-multi-2', episode_id: bedEpisodeId },
    ]);
  });

  it('IT-FALL-003 creates zero incidents on CANCELLED, CANDIDATE, malformed AI payloads, and AI HTTP 500', async () => {
    const scenarios: Array<
      (call: RecordedAiCall) => { status: number; body: Record<string, unknown> }
    > = [
      (call) => ({
        status: 200,
        body: {
          trackId: call.trackId,
          cameraSlug: call.cameraSlug,
          sourceSessionId: call.sourceSessionId,
          frameId: call.frameId,
          observedAt: call.frameTimestamp,
          poseAvailable: true,
          state: 'CANCELLED',
          reason: 'PERSON_RECOVERED',
          processedAt: call.frameTimestamp,
          modelVersion: 'c4-fall-paths-v1',
          error: null,
        },
      }),
      (call) => ({
        status: 200,
        body: {
          trackId: call.trackId,
          cameraSlug: call.cameraSlug,
          sourceSessionId: call.sourceSessionId,
          frameId: call.frameId,
          observedAt: call.frameTimestamp,
          poseAvailable: true,
          state: 'CANDIDATE',
          reason: 'IMMOBILITY_PENDING',
          immobileSeconds: 1.8,
          torsoAngleDeg: 18,
          processedAt: call.frameTimestamp,
          modelVersion: 'c4-fall-paths-v1',
          error: null,
        },
      }),
      // Malformed CONFIRMED: immobileSeconds <= thresholdSeconds (3) and torsoAngleDeg >= 60
      (call) => ({
        status: 200,
        body: {
          ...confirmedResponseFor(call),
          immobileSeconds: 2.5,
          torsoAngleDeg: 75,
        },
      }),
      // Mismatched trackId identity
      (call) => ({
        status: 200,
        body: {
          ...confirmedResponseFor(call),
          trackId: 'foreign-track',
        },
      }),
      // AI HTTP 500 failure
      () => ({
        status: 500,
        body: { detail: 'Model inference failed' },
      }),
    ];

    for (const responder of scenarios) {
      aiResponder = responder;
      const nowSec = Date.now() / 1000;
      await consumer.handlePoseFrame(
        packEnvelope({
          frameId: randomUUID(),
          sourceSessionId: 'session-negative',
          frameTimestampSec: nowSec,
          persons: [
            {
              trackId: 'track-neg',
              observedAt: nowSec,
              boundingBox: { x: 0.6, y: 0.6, width: 0.2, height: 0.2 },
            },
          ],
        }),
      );
    }

    expect(recordedAiCalls).toHaveLength(scenarios.length);
    expect((await pool.query('SELECT id FROM fall_incidents')).rows).toHaveLength(0);
    expect((await pool.query('SELECT id FROM events')).rows).toHaveLength(0);
  });

  it('blocks admission when household m2a_fall_enabled=false, camera is disabled, or frame is stale', async () => {
    aiResponder = (call) => ({ status: 200, body: confirmedResponseFor(call) });

    // 1) Stale frame (> POSE_MAX_STALE_FRAME_SECONDS = 2s)
    const staleSec = Date.now() / 1000 - 10;
    await consumer.handlePoseFrame(
      packEnvelope({
        frameId: randomUUID(),
        sourceSessionId: 'session-stale',
        frameTimestampSec: staleSec,
        persons: [
          {
            trackId: 'track-1',
            observedAt: staleSec,
            boundingBox: { x: 0.6, y: 0.6, width: 0.2, height: 0.2 },
          },
        ],
      }),
    );
    expect(recordedAiCalls).toHaveLength(0);

    // 2) household_ai_module_settings.m2a_fall_enabled = false (migration 0027)
    await pool.query(
      `INSERT INTO household_ai_module_settings(owner_user_id, m2a_fall_enabled)
       VALUES ($1, false)
       ON CONFLICT (owner_user_id) DO UPDATE SET m2a_fall_enabled = false`,
      [cameraOwner],
    );
    const disabledModuleSec = Date.now() / 1000;
    await consumer.handlePoseFrame(
      packEnvelope({
        frameId: randomUUID(),
        sourceSessionId: 'session-m2a-off',
        frameTimestampSec: disabledModuleSec,
        persons: [
          {
            trackId: 'track-1',
            observedAt: disabledModuleSec,
            boundingBox: { x: 0.6, y: 0.6, width: 0.2, height: 0.2 },
          },
        ],
      }),
    );
    expect(recordedAiCalls).toHaveLength(0);

    // 3) Re-enable m2a_fall_enabled, disable camera -> still blocked
    await pool.query(
      'UPDATE household_ai_module_settings SET m2a_fall_enabled = true WHERE owner_user_id = $1',
      [cameraOwner],
    );
    await pool.query('UPDATE cameras SET is_enabled = false WHERE id = $1', [cameraId]);
    const disabledCamSec = Date.now() / 1000;
    await consumer.handlePoseFrame(
      packEnvelope({
        frameId: randomUUID(),
        sourceSessionId: 'session-cam-off',
        frameTimestampSec: disabledCamSec,
        persons: [
          {
            trackId: 'track-1',
            observedAt: disabledCamSec,
            boundingBox: { x: 0.6, y: 0.6, width: 0.2, height: 0.2 },
          },
        ],
      }),
    );
    expect(recordedAiCalls).toHaveLength(0);
    expect((await pool.query('SELECT id FROM fall_incidents')).rows).toHaveLength(0);

    // 4) Re-enable camera -> fresh frame is admitted and confirmed
    await pool.query('UPDATE cameras SET is_enabled = true WHERE id = $1', [cameraId]);
    const freshSec = Date.now() / 1000;
    await consumer.handlePoseFrame(
      packEnvelope({
        frameId: randomUUID(),
        sourceSessionId: 'session-recovered',
        frameTimestampSec: freshSec,
        persons: [
          {
            trackId: 'track-1',
            observedAt: freshSec,
            boundingBox: { x: 0.6, y: 0.6, width: 0.2, height: 0.2 },
          },
        ],
      }),
    );
    await drainOutbox();

    expect(recordedAiCalls).toHaveLength(1);
    expect((await pool.query('SELECT id FROM fall_incidents')).rows).toHaveLength(1);
  });
});
