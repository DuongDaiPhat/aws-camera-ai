import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { CreateBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import { connectAsync, type MqttClient } from 'mqtt';
import { Pool } from 'pg';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { AiResultOutboxService } from '../../../src/ai-results/ai-result-outbox.service';
import { AiResultsModule } from '../../../src/ai-results/ai-results.module';
import { AuthModule } from '../../../src/auth/auth.module';
import { TOKEN_SERVICE, type AuthUser, type TokenService } from '../../../src/auth/auth.types';
import { DatabaseModule, PG_POOL } from '../../../src/database/database.module';
import { EscalationModule } from '../../../src/escalation/escalation.module';
import { EventsModule } from '../../../src/events/events.module';
import { episodeUuid } from '../../../src/fire/fire-evidence.validator';
import { FireMediaService } from '../../../src/fire/fire-media.service';
import { FireTelemetry } from '../../../src/fire/fire-telemetry.service';
import { FireModule } from '../../../src/fire/fire.module';
import { MediaModule } from '../../../src/media/media.module';
import { NotificationRegistrationProvider } from '../../../src/notification-cloud/notification-registration.provider';
import { STORAGE_SERVICE, type IStorageService } from '../../../src/storage/storage.interface';
import { StorageModule } from '../../../src/storage/storage.module';

const INTERNAL_SERVICE_TOKEN = 'c4-fire-internal-service-token-32ch';
const AI_INTERNAL_TOKEN = 'c4-fire-ai-internal-token-32-chars';
const MODEL_VERSION = 'fire-smoke-yolo26n-checkpoint-nms-v2';
const FIRE_BUCKET = 'c4-fire-media';
const FIRE_TOPIC = 'frigate/camerai/fire/frames';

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

function packFireEnvelope(params: {
  cameraSlug: string;
  sourceSessionId: string;
  frameId: string;
  frameTimestamp: string;
  jpeg: Buffer;
}): Buffer {
  const header = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      cameraSlug: params.cameraSlug,
      sourceSessionId: params.sourceSessionId,
      frameId: params.frameId,
      frameTimestamp: params.frameTimestamp,
      frameWidth: 640,
      frameHeight: 480,
    }),
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(header.length);
  return Buffer.concat([length, header, params.jpeg]);
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((done) => setTimeout(done, 25));
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

describe('IT-ORCH-FIRE-001 M3 Fire full runtime pipeline (PG16 + Mosquitto + MinIO + Health + Media)', () => {
  jest.setTimeout(120_000);

  const containers: StartedTestContainer[] = [];
  let app: INestApplication | undefined;
  let pool: Pool;
  let s3: S3Client;
  let mqtt: MqttClient;
  let aiServer: Server;
  let frigateServer: Server;
  let origin: string;
  let outbox: AiResultOutboxService;
  let telemetry: FireTelemetry;
  let fireMedia: FireMediaService;
  let storage: IStorageService;

  let ownerUser: AuthUser;
  let ownerToken: string;
  let cameraId: string;
  const cameraSlug = 'fire_runtime_qa';

  const jpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCVAJb/2Q==',
    'base64',
  );
  const validMp4 = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom'),
    Buffer.from('c4-fire-runtime-mp4-data'),
  ]);

  let aiHealthStatus: 'READY' | 'DEGRADED' = 'READY';
  let aiDetectCalls = 0;
  let frigateClipMode: 'VALID_MP4' | 'INVALID_MP4' | 'HTTP_404' = 'VALID_MP4';
  const aiInstanceId = randomUUID();
  const aiTracks = new Map<
    string,
    Array<{ frameId: string; observedAt: string; confidence: number }>
  >();

  beforeAll(async () => {
    const postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'fire_runtime_test',
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'isolated-fire-fixture',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();
    containers.push(postgres);

    const minio = await new GenericContainer('quay.io/minio/minio:RELEASE.2025-09-07T16-13-09Z')
      .withEnvironment({ MINIO_ROOT_USER: 'fire-qa', MINIO_ROOT_PASSWORD: 'fire-qa-password' })
      .withCommand(['server', '/data'])
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000))
      .start();
    containers.push(minio);

    const broker = await new GenericContainer('eclipse-mosquitto:2')
      .withCopyContentToContainer([
        {
          content: 'listener 1883 0.0.0.0\nallow_anonymous true\npersistence false\n',
          target: '/mosquitto/config/mosquitto.conf',
        },
      ])
      .withExposedPorts(1883)
      .withWaitStrategy(Wait.forLogMessage(/mosquitto version .* running/))
      .start();
    containers.push(broker);

    const minioEndpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
    const mqttUrl = `mqtt://${broker.getHost()}:${broker.getMappedPort(1883)}`;

    s3 = new S3Client({
      endpoint: minioEndpoint,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: 'fire-qa', secretAccessKey: 'fire-qa-password' },
    });
    await s3.send(new CreateBucketCommand({ Bucket: FIRE_BUCKET }));

    aiServer = createServer((req, res) => {
      if (req.headers['x-internal-token'] !== AI_INTERNAL_TOKEN) {
        res.writeHead(401).end();
        return;
      }
      if (req.method === 'GET' && req.url === '/fire/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            status: aiHealthStatus,
            instanceId: aiInstanceId,
            modelVersion: MODEL_VERSION,
            modelLoaded: true,
            requestCount: aiDetectCalls,
            errorCount: 0,
            staleFrameCount: 0,
            capacityRejectedCount: 0,
            inFlight: 0,
            lastRequestAt: new Date().toISOString(),
            lastSuccessAt: new Date().toISOString(),
            lastErrorCode: null,
            lastDurationMs: 12,
          }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        aiDetectCalls++;
        const fields = parseMultipartFields(Buffer.concat(chunks), req.headers['content-type']);
        const slug = fields.cameraSlug ?? '';
        const session = fields.sourceSessionId ?? '';
        const frameId = fields.frameId ?? '';
        const observedAt = fields.frameTimestamp ?? new Date().toISOString();
        const key = `${slug}:${session}`;
        const history = aiTracks.get(key) ?? [];
        const confidence = 0.88;
        history.push({ frameId, observedAt, confidence });
        const windowEntries = history.slice(-3);
        aiTracks.set(key, windowEntries);

        const confirmed = windowEntries.length === 3;
        const firstQualifiedAt = windowEntries[0].observedAt;
        const episodeId = episodeUuid(slug, session, firstQualifiedAt);

        res.writeHead(200, { 'Content-Type': 'application/json' }).end(
          JSON.stringify({
            confirmed,
            detections: [
              {
                label: 'fire',
                confidence,
                boundingBox: { x: 0.15, y: 0.2, width: 0.3, height: 0.35 },
              },
            ],
            modelVersion: MODEL_VERSION,
            processedAt: new Date().toISOString(),
            cameraSlug: slug,
            sourceSessionId: session,
            frameId,
            observedAt,
            isReplay: false,
            consecutiveFrames: windowEntries.length,
            requiredFrames: 3,
            maxConfidence: confidence,
            episodeId,
            firstQualifiedAt,
            confirmedAt: confirmed ? observedAt : null,
            windowSeconds: 5,
            maxFrameGapSeconds: 1,
            thresholdUsed: 0.5,
            qualifyingFrameIds: windowEntries.map((item) => item.frameId),
            qualifyingFrameTimestamps: windowEntries.map((item) => item.observedAt),
            incidentConfidence: confirmed
              ? Math.min(...windowEntries.map((i) => i.confidence))
              : null,
            confidencePolicyVersion: 'fire-only-temporal-min-v1',
            reason: confirmed ? 'CONFIRMED' : 'INSUFFICIENT_FRAMES',
            error: null,
          }),
        );
      });
    });
    await new Promise<void>((done) => aiServer.listen(0, '127.0.0.1', done));

    frigateServer = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (frigateClipMode === 'HTTP_404') {
          res.writeHead(404).end();
          return;
        }
        if (frigateClipMode === 'INVALID_MP4') {
          res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(Buffer.from('not-an-mp4-stream'));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(validMp4);
      });
    });
    await new Promise<void>((done) => frigateServer.listen(0, '127.0.0.1', done));

    const example = parseEnv(
      await readFile(resolve(__dirname, '../../../../../.env.example'), 'utf8'),
    );
    const databaseUrl = `postgresql://postgres:isolated-fire-fixture@${postgres.getHost()}:${postgres.getMappedPort(5432)}/fire_runtime_test`;
    const settings = {
      ...example,
      DATABASE_URL: databaseUrl,
      MQTT_URL: mqttUrl,
      MQTT_TOPIC_FIRE_FRAMES: FIRE_TOPIC,
      AI_SERVICE_URL: `http://127.0.0.1:${(aiServer.address() as AddressInfo).port}`,
      FRIGATE_URL: `http://127.0.0.1:${(frigateServer.address() as AddressInfo).port}`,
      MINIO_ENDPOINT: minioEndpoint,
      MINIO_PUBLIC_ENDPOINT: minioEndpoint,
      MINIO_ROOT_USER: 'fire-qa',
      MINIO_ROOT_PASSWORD: 'fire-qa-password',
      STORAGE_BUCKET: FIRE_BUCKET,
      STORAGE_PROVIDER: 'minio',
      AUTH_PROVIDER: 'jwt',
      JWT_SECRET: randomUUID(),
      JWT_ACCESS_TTL: '3600',
      JWT_REFRESH_TTL: '7200',
      INTERNAL_SERVICE_TOKEN,
      AI_INTERNAL_TOKEN,
      M3_ENABLED: 'true',
      FIRE_MODEL_VERSION: MODEL_VERSION,
      FIRE_MAX_FRAME_GAP_SECONDS: '1',
      FIRE_FRAME_MAX_AGE_SECONDS: '5',
      FIRE_HEALTH_STALE_SECONDS: '10',
      FIRE_DELIVERY_POLL_MS: '100',
      FIRE_MEDIA_READY_DELAY_SECONDS: '0.05',
      FIRE_MEDIA_RETRY_SECONDS: '0.05',
      AI_RESULT_OUTBOX_POLL_MS: '1000',
      AI_RESULT_OUTBOX_LEASE_SECONDS: '30',
      AI_RESULT_OUTBOX_RETRY_SECONDS: '1',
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
        AiResultsModule,
        FireModule,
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
    for (const file of (await readdir(migrationsDir)).filter((f) => f.endsWith('.sql')).sort()) {
      await pool.query(await readFile(resolve(migrationsDir, file), 'utf8'));
    }

    await app.init();
    await app.listen(0, '127.0.0.1');
    origin = `${await app.getUrl()}/api/v1`;

    outbox = app.get(AiResultOutboxService);
    telemetry = app.get(FireTelemetry);
    fireMedia = app.get(FireMediaService);
    storage = app.get<IStorageService>(STORAGE_SERVICE);

    const ownerId = randomUUID();
    const deviceId = randomUUID();
    cameraId = randomUUID();
    ownerUser = {
      id: ownerId,
      email: 'fire-runtime@example.test',
      passwordHash: 'unused',
      fullName: 'Fire Runtime QA',
      role: 'ADMIN',
      isActive: true,
      failedLoginCount: 0,
      lockedUntil: null,
      lastLoginAt: null,
      createdAt: new Date(),
    };
    await pool.query(
      "INSERT INTO users(id, email, password_hash, full_name, role) VALUES ($1, $2, 'unused', $3, 'ADMIN')",
      [ownerUser.id, ownerUser.email, ownerUser.fullName],
    );
    await pool.query(
      "INSERT INTO devices(id, owner_user_id, name, status) VALUES ($1, $2, 'Fire Gateway', 'ONLINE')",
      [deviceId, ownerUser.id],
    );
    await pool.query(
      "INSERT INTO cameras(id, device_id, name, slug, rtsp_url, is_enabled, detection_enabled) VALUES ($1, $2, 'Kitchen Fire Cam', $3, 'rtsp://127.0.0.1/fire', true, true)",
      [cameraId, deviceId, cameraSlug],
    );
    ownerToken = app.get<TokenService>(TOKEN_SERVICE).issueTokenPair(ownerUser).accessToken;

    mqtt = await connectAsync(mqttUrl);
    await waitUntil(() => telemetry.mqttConnected, 'FireFramesConsumer MQTT connection');
  });

  afterAll(async () => {
    try {
      await mqtt?.endAsync();
    } finally {
      try {
        await app?.close();
      } finally {
        try {
          if (aiServer) await new Promise<void>((done) => aiServer.close(() => done()));
          if (frigateServer) await new Promise<void>((done) => frigateServer.close(() => done()));
        } finally {
          s3?.destroy();
          for (const container of containers.reverse()) await container.stop();
        }
      }
    }
  });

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

  it('IT-ORCH-FIRE-001 executes MQTT -> FireProcessor -> PG16 -> MinIO snapshot/clip -> P0 NOTIFIED + SSE + /internal/fire/health', async () => {
    // 1) /internal/fire/health requires valid X-Internal-Token and reports DEGRADED before frames
    expect((await fetch(`${origin}/internal/fire/health`)).status).toBe(401);
    const initialHealth = await fetch(`${origin}/internal/fire/health`, {
      headers: { 'x-internal-token': INTERNAL_SERVICE_TOKEN },
    });
    expect(initialHealth.status).toBe(200);
    expect(await initialHealth.json()).toMatchObject({
      status: 'DEGRADED',
      mqttConnected: true,
      databaseAvailable: true,
      cameras: [expect.objectContaining({ slug: cameraSlug, status: 'NO_FRAMES' })],
    });

    const abort = new AbortController();
    const sseRes = await fetch(`${origin}/events/stream?token=${ownerToken}`, {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(15_000)]),
    });
    expect(sseRes.status).toBe(200);
    const sseReader = sseRes.body!.getReader();

    try {
      const baseMs = Date.now() - 1200;
      const session = 'fire-session-e2e';
      const timestamps = [
        new Date(baseMs).toISOString(),
        new Date(baseMs + 400).toISOString(),
        new Date(baseMs + 800).toISOString(),
      ];

      for (let i = 0; i < 3; i++) {
        const expectedProcessed = telemetry.counters.processedFrames + 1;
        await mqtt.publishAsync(
          FIRE_TOPIC,
          packFireEnvelope({
            cameraSlug,
            sourceSessionId: session,
            frameId: `fire-f-${i + 1}`,
            frameTimestamp: timestamps[i],
            jpeg,
          }),
          { qos: 1, retain: false },
        );
        await waitUntil(
          () => telemetry.counters.processedFrames >= expectedProcessed,
          `fire frame ${i + 1} processed`,
        );
      }

      // Wait for FireDeliveryService -> APPLIED and FireMediaService -> SNAPSHOT + CLIP
      let eventId = '';
      await waitUntil(async () => {
        const incidentRes = await pool.query<{ event_id: string; delivery_status: string }>(
          "SELECT event_id, delivery_status FROM fire_incidents WHERE camera_id = $1 AND delivery_status = 'APPLIED' LIMIT 1",
          [cameraId],
        );
        if (!incidentRes.rows[0]) return false;
        eventId = incidentRes.rows[0].event_id;
        const mediaRes = await pool.query<{ media_type: string }>(
          'SELECT media_type FROM event_media WHERE event_id = $1',
          [eventId],
        );
        return (
          mediaRes.rows.some((r) => r.media_type === 'SNAPSHOT') &&
          mediaRes.rows.some((r) => r.media_type === 'CLIP')
        );
      }, 'applied fire_incident with SNAPSHOT and CLIP');

      await drainOutbox();

      const eventRow = (
        await pool.query<{
          event_type: string;
          priority: string;
          status: string;
          ai_label: string;
        }>('SELECT event_type, priority, status, ai_label FROM events WHERE id = $1', [eventId])
      ).rows[0];
      expect(eventRow).toEqual({
        event_type: 'FIRE_SMOKE_DETECTED',
        priority: 'P0',
        status: 'NOTIFIED',
        ai_label: 'FIRE_SMOKE_DETECTED',
      });

      expect(
        (await pool.query('SELECT * FROM event_ai_result_receipts WHERE event_id = $1', [eventId]))
          .rows,
      ).toHaveLength(1);

      const mediaRows = (
        await pool.query<{ media_type: string; object_key: string; checksum_sha256: string }>(
          'SELECT media_type, object_key, checksum_sha256 FROM event_media WHERE event_id = $1',
          [eventId],
        )
      ).rows;
      const snapshotRow = mediaRows.find((r) => r.media_type === 'SNAPSHOT')!;
      const clipRow = mediaRows.find((r) => r.media_type === 'CLIP')!;
      expect(await storage.download(snapshotRow.object_key)).toEqual(jpeg);
      expect(await storage.download(clipRow.object_key)).toEqual(validMp4);
      expect(snapshotRow.checksum_sha256).toBe(createHash('sha256').update(jpeg).digest('hex'));
      expect(clipRow.checksum_sha256).toBe(createHash('sha256').update(validMp4).digest('hex'));

      // Verify SSE emitted event.updated for the P0 fire event
      const decoder = new TextDecoder();
      let ssePayload = '';
      while (!ssePayload.includes(eventId)) {
        const next = await sseReader.read();
        if (next.done) break;
        ssePayload += decoder.decode(next.value, { stream: true });
      }
      expect(ssePayload).toContain('event: event.updated');
      expect(ssePayload).toContain(eventId);

      // Health is READY while AI is READY, and flips to DEGRADED when AI reports DEGRADED
      const readyHealth = await (
        await fetch(`${origin}/internal/fire/health`, {
          headers: { 'x-internal-token': INTERNAL_SERVICE_TOKEN },
        })
      ).json();
      expect(readyHealth).toMatchObject({
        status: 'READY',
        counters: expect.objectContaining({ confirmedEpisodes: 1 }),
        cameras: [expect.objectContaining({ slug: cameraSlug, status: 'READY' })],
      });

      aiHealthStatus = 'DEGRADED';
      const degradedHealth = await (
        await fetch(`${origin}/internal/fire/health`, {
          headers: { 'x-internal-token': INTERNAL_SERVICE_TOKEN },
        })
      ).json();
      expect(degradedHealth).toMatchObject({
        status: 'DEGRADED',
        ai: expect.objectContaining({ status: 'DEGRADED' }),
      });
    } finally {
      aiHealthStatus = 'READY';
      abort.abort();
    }
  });

  it('recovers orphaned MinIO snapshot record and rejects invalid non-ftyp MP4 before persisting valid clip', async () => {
    const eventId = randomUUID();
    const firstQualifiedAt = new Date(Date.now() - 15_000);
    const confirmedAt = new Date(Date.now() - 10_000);
    const datePrefix = confirmedAt.toISOString().slice(0, 10).replaceAll('-', '/');
    const snapshotKey = `events/${datePrefix}/${eventId}/snapshot.jpg`;

    // Upload snapshot directly to MinIO without creating event_media row (simulates crash recovery)
    await storage.upload(snapshotKey, jpeg, 'image/jpeg');

    await pool.query(
      "INSERT INTO events(id, camera_id, event_type, priority, source, detected_at) VALUES ($1, $2, 'FIRE_SMOKE_DETECTED', 'P0', 'AI_SERVICE', $3)",
      [eventId, cameraId, confirmedAt],
    );
    await pool.query(
      `INSERT INTO fire_incidents(
         camera_id, source_session_id, episode_id, event_id,
         first_qualified_at, confirmed_at, observed_clear_at,
         model_version, rule_snapshot, result_id, pending_payload,
         delivery_status, applied_at, available_at
       )
       VALUES ($1, 'recovery-session', $2, $3, $4, $5, $5, $6, '{}'::jsonb, $7, '{}'::jsonb, 'APPLIED', now(), now() - interval '10 seconds')`,
      [cameraId, randomUUID(), eventId, firstQualifiedAt, confirmedAt, MODEL_VERSION, randomUUID()],
    );

    // 1) Frigate serves invalid non-MP4 -> SNAPSHOT is recovered from MinIO, CLIP fails validation and is NOT persisted
    frigateClipMode = 'INVALID_MP4';
    await expect(fireMedia.dispatch()).rejects.toThrow('Invalid fire camera MP4');
    let mediaTypes = (
      await pool.query<{ media_type: string }>(
        'SELECT media_type FROM event_media WHERE event_id = $1',
        [eventId],
      )
    ).rows
      .map((r) => r.media_type)
      .sort();
    expect(mediaTypes).toEqual(['SNAPSHOT']);

    // 2) Frigate recovers with valid ftyp MP4 -> retry persists CLIP cleanly
    frigateClipMode = 'VALID_MP4';
    await pool.query(
      "UPDATE fire_incidents SET available_at = now() - interval '1 second' WHERE event_id = $1",
      [eventId],
    );
    await fireMedia.dispatch();
    mediaTypes = (
      await pool.query<{ media_type: string }>(
        'SELECT media_type FROM event_media WHERE event_id = $1',
        [eventId],
      )
    ).rows
      .map((r) => r.media_type)
      .sort();
    expect(mediaTypes).toEqual(['CLIP', 'SNAPSHOT']);
  });

  it('blocks frame admission when household m3_fire_enabled=false or camera detection_enabled=false', async () => {
    const callsBefore = aiDetectCalls;

    await pool.query(
      `INSERT INTO household_ai_module_settings(owner_user_id, m3_fire_enabled)
       VALUES ($1, false)
       ON CONFLICT (owner_user_id) DO UPDATE SET m3_fire_enabled = false`,
      [ownerUser.id],
    );

    const receivedBefore1 = telemetry.counters.receivedFrames;
    await mqtt.publishAsync(
      FIRE_TOPIC,
      packFireEnvelope({
        cameraSlug,
        sourceSessionId: 'blocked-m3',
        frameId: 'blocked-1',
        frameTimestamp: new Date().toISOString(),
        jpeg,
      }),
      { qos: 0, retain: false },
    );
    await waitUntil(
      () => telemetry.counters.receivedFrames > receivedBefore1,
      'MQTT frame received while m3_fire_enabled=false',
    );
    // Give pump a brief micro-check by querying health endpoint (serialized HTTP roundtrip)
    await fetch(`${origin}/internal/fire/health`, {
      headers: { 'x-internal-token': INTERNAL_SERVICE_TOKEN },
    });
    expect(aiDetectCalls).toBe(callsBefore);

    await pool.query(
      'UPDATE household_ai_module_settings SET m3_fire_enabled = true WHERE owner_user_id = $1',
      [ownerUser.id],
    );
    await pool.query('UPDATE cameras SET detection_enabled = false WHERE id = $1', [cameraId]);

    const receivedBefore2 = telemetry.counters.receivedFrames;
    await mqtt.publishAsync(
      FIRE_TOPIC,
      packFireEnvelope({
        cameraSlug,
        sourceSessionId: 'blocked-det',
        frameId: 'blocked-2',
        frameTimestamp: new Date().toISOString(),
        jpeg,
      }),
      { qos: 0, retain: false },
    );
    await waitUntil(
      () => telemetry.counters.receivedFrames > receivedBefore2,
      'MQTT frame received while detection_enabled=false',
    );
    await fetch(`${origin}/internal/fire/health`, {
      headers: { 'x-internal-token': INTERNAL_SERVICE_TOKEN },
    });
    expect(aiDetectCalls).toBe(callsBefore);

    await pool.query('UPDATE cameras SET detection_enabled = true WHERE id = $1', [cameraId]);
  });
});
