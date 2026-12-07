import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { CreateBucketCommand, DeleteObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { hash } from 'argon2';
import cookieParser from 'cookie-parser';
import { Pool } from 'pg';
import sharp from 'sharp';
import { GenericContainer, Wait, type StartedTestContainer } from 'testcontainers';
import { AuthModule } from '../../../src/auth/auth.module';
import type { UserRole } from '../../../src/auth/auth.types';
import { DatabaseModule, PG_POOL } from '../../../src/database/database.module';
import { EscalationModule } from '../../../src/escalation/escalation.module';
import { EventsModule } from '../../../src/events/events.module';
import { EventMediaRepository } from '../../../src/media/event-media.repository';
import { FrigateMediaAdapter } from '../../../src/media/frigate-media.adapter';
import { MediaModule } from '../../../src/media/media.module';
import { MediaService } from '../../../src/media/media.service';
import { NotificationRegistrationProvider } from '../../../src/notification-cloud/notification-registration.provider';
import { MinioStorageService } from '../../../src/storage/minio-storage.service';
import { StorageModule } from '../../../src/storage/storage.module';
import { STORAGE_SERVICE, type IStorageService } from '../../../src/storage/storage.interface';

const PASSWORD = 'C4-media-qa-password!';
const BUCKET = 'c4-media-qa';
const MINIO_USER = 'media-qa-user';
const MINIO_PASS = 'media-qa-password';

interface Actor {
  id: string;
  email: string;
  token: string;
}

describe('Media & MinIO S3 Storage integration (PostgreSQL 16 + MinIO + Frigate HTTP)', () => {
  jest.setTimeout(120_000);

  const containers: StartedTestContainer[] = [];
  let app: INestApplication | undefined;
  let pool: Pool;
  let s3: S3Client;
  let frigateServer: Server;
  let frigateOrigin: string;
  let minioEndpoint: string;
  let origin: string;
  let mediaService: MediaService;
  let eventMediaRepo: EventMediaRepository;
  let storageService: IStorageService;
  let frigateAdapter: FrigateMediaAdapter;
  let passwordHash: string;

  let caregiverA: Actor;
  let viewerAGranted: Actor;
  let viewerAUngranted: Actor;
  let caregiverB: Actor;
  let cameraA: string;
  let cameraB: string;

  let jpegBytes: Buffer;
  const mp4Bytes = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x18]),
    Buffer.from('ftypisom'),
    Buffer.from('c4-media-qa-mp4-fixture'),
  ]);

  let frigateSnapshotStatus = 200;
  let frigateClipStatus = 200;
  let frigateRequests: string[] = [];

  beforeAll(async () => {
    jpegBytes = await sharp({
      create: { width: 120, height: 80, channels: 3, background: { r: 220, g: 40, b: 30 } },
    })
      .jpeg()
      .toBuffer();

    const postgres = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'media_integration',
        POSTGRES_USER: 'postgres',
        POSTGRES_PASSWORD: 'isolated-media-fixture',
      })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();
    containers.push(postgres);

    const minio = await new GenericContainer('quay.io/minio/minio:RELEASE.2025-09-07T16-13-09Z')
      .withEnvironment({ MINIO_ROOT_USER: MINIO_USER, MINIO_ROOT_PASSWORD: MINIO_PASS })
      .withCommand(['server', '/data'])
      .withExposedPorts(9000)
      .withWaitStrategy(Wait.forHttp('/minio/health/live', 9000))
      .start();
    containers.push(minio);

    minioEndpoint = `http://${minio.getHost()}:${minio.getMappedPort(9000)}`;
    s3 = new S3Client({
      endpoint: minioEndpoint,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId: MINIO_USER, secretAccessKey: MINIO_PASS },
    });
    await s3.send(new CreateBucketCommand({ Bucket: BUCKET }));

    frigateServer = createServer((req, res) => {
      const url = req.url ?? '';
      frigateRequests.push(url);
      req.resume();
      req.on('end', () => {
        if (url.includes('/snapshot.jpg')) {
          if (frigateSnapshotStatus !== 200) {
            res.writeHead(frigateSnapshotStatus).end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'image/jpeg' }).end(jpegBytes);
          return;
        }
        if (url.includes('/clip.mp4')) {
          if (frigateClipStatus !== 200) {
            res.writeHead(frigateClipStatus).end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'video/mp4' }).end(mp4Bytes);
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((done) => frigateServer.listen(0, '127.0.0.1', done));
    frigateOrigin = `http://127.0.0.1:${(frigateServer.address() as AddressInfo).port}`;

    const example = parseEnv(
      await readFile(resolve(__dirname, '../../../../../.env.example'), 'utf8'),
    );
    const databaseUrl = `postgresql://postgres:isolated-media-fixture@${postgres.getHost()}:${postgres.getMappedPort(5432)}/media_integration`;
    const settings = {
      ...example,
      DATABASE_URL: databaseUrl,
      AUTH_PROVIDER: 'jwt',
      JWT_SECRET: randomUUID(),
      JWT_ACCESS_TTL: '3600',
      JWT_REFRESH_TTL: '7200',
      FRIGATE_URL: frigateOrigin,
      MINIO_ENDPOINT: minioEndpoint,
      MINIO_PUBLIC_ENDPOINT: minioEndpoint,
      MINIO_ROOT_USER: MINIO_USER,
      MINIO_ROOT_PASSWORD: MINIO_PASS,
      STORAGE_BUCKET: BUCKET,
      STORAGE_PROVIDER: 'minio',
      STORAGE_PRESIGN_TTL_SECONDS: '900',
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
    mediaService = app.get(MediaService);
    eventMediaRepo = app.get(EventMediaRepository);
    storageService = app.get<IStorageService>(STORAGE_SERVICE);
    frigateAdapter = app.get(FrigateMediaAdapter);
    passwordHash = await hash(PASSWORD);

    caregiverA = await seedActor('media-owner-a@example.test', 'CAREGIVER');
    viewerAGranted = await seedActor('media-viewer-granted@example.test', 'VIEWER', caregiverA.id);
    viewerAUngranted = await seedActor(
      'media-viewer-ungranted@example.test',
      'VIEWER',
      caregiverA.id,
    );
    caregiverB = await seedActor('media-owner-b@example.test', 'CAREGIVER');

    cameraA = await seedCamera(caregiverA.id, 'media_cam_a');
    cameraB = await seedCamera(caregiverB.id, 'media_cam_b');

    await pool.query(
      'INSERT INTO camera_access_grants(user_id, camera_id, can_live, can_playback) VALUES ($1, $2, true, true)',
      [viewerAGranted.id, cameraA],
    );
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      try {
        if (frigateServer) await new Promise<void>((done) => frigateServer.close(() => done()));
      } finally {
        s3?.destroy();
        for (const container of containers.reverse()) await container.stop();
      }
    }
  });

  async function seedActor(
    email: string,
    role: UserRole,
    householdOwnerId?: string,
  ): Promise<Actor> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users(email, password_hash, full_name, role, household_owner_id)
       VALUES ($1, $2, 'Media QA', $3, $4)
       RETURNING id`,
      [email, passwordHash, role, householdOwnerId ?? null],
    );
    const loginRes = await fetch(`${origin}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD }),
    });
    expect(loginRes.status).toBe(200);
    const { accessToken } = (await loginRes.json()) as { accessToken: string };
    return { id: rows[0].id, email, token: accessToken };
  }

  async function seedCamera(ownerUserId: string, slug: string): Promise<string> {
    const { rows: devices } = await pool.query<{ id: string }>(
      `INSERT INTO devices(owner_user_id, name, device_type, status)
       VALUES ($1, $2, 'EDGE_GATEWAY', 'ONLINE')
       RETURNING id`,
      [ownerUserId, slug],
    );
    const { rows: cameras } = await pool.query<{ id: string }>(
      `INSERT INTO cameras(device_id, name, slug, rtsp_url)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [devices[0].id, slug, slug, `rtsp://127.0.0.1:8554/${slug}`],
    );
    return cameras[0].id;
  }

  async function insertEvent(cameraId: string): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO events(camera_id, event_type, status, priority, source, detected_at)
       VALUES ($1, 'FALL_DETECTED', 'NOTIFIED', 'P1', 'AI_SERVICE', now())
       RETURNING id`,
      [cameraId],
    );
    return rows[0].id;
  }

  it('serves presigned MinIO URLs via GET /events/:id/media, downloads exact bytes, rejects unsigned/tampered URLs, and honors MINIO_PUBLIC_ENDPOINT', async () => {
    const eventId = await insertEvent(cameraA);
    const observedAt = new Date('2026-12-07T04:15:00Z');

    const snapshot = await mediaService.storeCameraSnapshot(
      eventId,
      observedAt,
      jpegBytes,
      120,
      80,
    );
    expect(snapshot).not.toBeNull();
    expect(snapshot?.object_key).toBe(`events/2026/12/07/${eventId}/snapshot.jpg`);
    expect(snapshot?.checksum_sha256).toBe(createHash('sha256').update(jpegBytes).digest('hex'));

    const response = await fetch(`${origin}/events/${eventId}/media`, {
      headers: { Authorization: `Bearer ${caregiverA.token}` },
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{
        id: string;
        mediaType: string;
        url: string;
        expiresAt: string;
        contentType: string;
        sizeBytes: number;
        width: number;
        height: number;
      }>;
    };
    expect(body.data).toHaveLength(1);
    const item = body.data[0];
    expect(item).toMatchObject({
      mediaType: 'SNAPSHOT',
      contentType: 'image/jpeg',
      sizeBytes: jpegBytes.length,
      width: 120,
      height: 80,
    });
    const ttlRemainingMs = Date.parse(item.expiresAt) - Date.now();
    expect(ttlRemainingMs).toBeGreaterThan(840_000);
    expect(ttlRemainingMs).toBeLessThanOrEqual(905_000);

    // Download via real presigned URL -> exact bytes
    const downloaded = await fetch(item.url);
    expect(downloaded.status).toBe(200);
    expect(Buffer.from(await downloaded.arrayBuffer())).toEqual(jpegBytes);

    // Unsigned direct object URL and tampered signature must be rejected by MinIO (403)
    const unsignedUrl = `${minioEndpoint}/${BUCKET}/${snapshot!.object_key}`;
    expect((await fetch(unsignedUrl)).status).toBe(403);

    const parsed = new URL(item.url);
    parsed.searchParams.set('X-Amz-Signature', '0'.repeat(64));
    expect((await fetch(parsed.toString())).status).toBe(403);

    // MINIO_PUBLIC_ENDPOINT host binding check
    const publicPresigner = new MinioStorageService(
      new ConfigService({
        STORAGE_BUCKET: BUCKET,
        MINIO_ENDPOINT: minioEndpoint,
        MINIO_PUBLIC_ENDPOINT: 'http://public-media.example.test:9000',
        MINIO_ROOT_USER: MINIO_USER,
        MINIO_ROOT_PASSWORD: MINIO_PASS,
      }),
    );
    const publicPresigned = await publicPresigner.getPresignedUrl(snapshot!.object_key, 900);
    expect(new URL(publicPresigned.url).host).toBe('public-media.example.test:9000');
  });

  it('enforces household and camera_access_grants RBAC on GET /events/:id/media', async () => {
    const eventA = await insertEvent(cameraA);
    const eventB = await insertEvent(cameraB);
    await mediaService.storeBufferSnapshot(eventA, jpegBytes, new Date());

    expect((await fetch(`${origin}/events/${eventA}/media`)).status).toBe(401);
    expect(
      (
        await fetch(`${origin}/events/${eventA}/media`, {
          headers: { Authorization: `Bearer ${viewerAGranted.token}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${origin}/events/${eventA}/media`, {
          headers: { Authorization: `Bearer ${viewerAUngranted.token}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${origin}/events/${eventA}/media`, {
          headers: { Authorization: `Bearer ${caregiverB.token}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${origin}/events/${eventB}/media`, {
          headers: { Authorization: `Bearer ${caregiverA.token}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${origin}/events/${randomUUID()}/media`, {
          headers: { Authorization: `Bearer ${caregiverA.token}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${origin}/events/not-a-uuid/media`, {
          headers: { Authorization: `Bearer ${caregiverA.token}` },
        })
      ).status,
    ).toBe(400);
  });

  it('handles Frigate snapshot/clip download, idempotency, 404 fallback, and missing S3 object gracefully', async () => {
    frigateRequests = [];
    frigateSnapshotStatus = 200;
    frigateClipStatus = 200;

    const eventId = await insertEvent(cameraA);
    const trackId = `track-${randomUUID()}`;
    const eventDate = new Date('2026-12-07T05:00:00Z');

    const firstSnap = await mediaService.downloadAndStoreSnapshot(eventId, trackId, eventDate);
    expect(firstSnap).not.toBeNull();
    expect(firstSnap?.object_key).toBe(`events/2026/12/07/${eventId}/snapshot.jpg`);

    const firstClip = await mediaService.downloadAndStoreClip(eventId, trackId, eventDate, 12_500);
    expect(firstClip).not.toBeNull();
    expect(firstClip?.object_key).toBe(`events/2026/12/07/${eventId}/clip.mp4`);
    expect(firstClip?.duration_ms).toBe(12_500);
    expect(await storageService.download(firstClip!.object_key)).toEqual(mp4Bytes);

    // Repeat calls must short-circuit via existing DB media without contacting Frigate again
    const requestsBeforeRepeat = frigateRequests.length;
    const repeatSnap = await mediaService.downloadAndStoreSnapshot(eventId, trackId, eventDate);
    const repeatClip = await mediaService.downloadAndStoreClip(eventId, trackId, eventDate, 12_500);
    expect(repeatSnap?.id).toBe(firstSnap?.id);
    expect(repeatClip?.id).toBe(firstClip?.id);
    expect(frigateRequests.length).toBe(requestsBeforeRepeat);

    // Frigate 404 must return null and leave 0 event_media rows for that event
    const missingFrigateEvent = await insertEvent(cameraA);
    frigateSnapshotStatus = 404;
    frigateClipStatus = 404;
    expect(
      await mediaService.downloadAndStoreSnapshot(missingFrigateEvent, 'missing-track', eventDate),
    ).toBeNull();
    expect(
      await mediaService.downloadAndStoreClip(missingFrigateEvent, 'missing-track', eventDate),
    ).toBeNull();
    expect(await eventMediaRepo.findMediaByEventId(missingFrigateEvent, 10)).toHaveLength(0);

    // S3 missing object while DB row exists: API still responds 200 with presigned URL, MinIO returns 404;
    // and failing storage upload in storeCameraSnapshot returns null without throwing.
    await s3.send(new DeleteObjectCommand({ Bucket: BUCKET, Key: firstSnap!.object_key }));
    const mediaAfterS3Delete = await fetch(`${origin}/events/${eventId}/media`, {
      headers: { Authorization: `Bearer ${caregiverA.token}` },
    });
    expect(mediaAfterS3Delete.status).toBe(200);
    const mediaBody = (await mediaAfterS3Delete.json()) as {
      data: Array<{ mediaType: string; url: string }>;
    };
    const deletedSnapItem = mediaBody.data.find((entry) => entry.mediaType === 'SNAPSHOT')!;
    expect((await fetch(deletedSnapItem.url)).status).toBe(404);

    // If storageService.getPresignedUrl throws, EventsService.toEventSummary degrades thumbnailUrl to null
    const presignFailure = jest
      .spyOn(storageService, 'getPresignedUrl')
      .mockRejectedValueOnce(new Error('S3 presign unavailable'));
    try {
      const listRes = await fetch(`${origin}/events?cameraId=${cameraA}`, {
        headers: { Authorization: `Bearer ${caregiverA.token}` },
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        data: Array<{ id: string; thumbnailUrl: string | null }>;
      };
      expect(listBody.data.find((item) => item.id === eventId)?.thumbnailUrl).toBeNull();
    } finally {
      presignFailure.mockRestore();
    }

    // Broken bucket upload in storeCameraSnapshot must fail gracefully (return null, 0 DB rows)
    const brokenMediaService = new MediaService(
      new ConfigService({
        STORAGE_PROVIDER: 'minio',
        STORAGE_BUCKET: 'non-existent-bucket-c4',
        MINIO_ENDPOINT: minioEndpoint,
        MINIO_ROOT_USER: MINIO_USER,
        MINIO_ROOT_PASSWORD: MINIO_PASS,
      }),
      eventMediaRepo,
      new MinioStorageService(
        new ConfigService({
          STORAGE_BUCKET: 'non-existent-bucket-c4',
          MINIO_ENDPOINT: minioEndpoint,
          MINIO_ROOT_USER: MINIO_USER,
          MINIO_ROOT_PASSWORD: MINIO_PASS,
        }),
      ),
    );
    const failedEventId = await insertEvent(cameraA);
    expect(
      await brokenMediaService.storeCameraSnapshot(failedEventId, eventDate, jpegBytes, 120, 80),
    ).toBeNull();
    expect(await eventMediaRepo.findMediaByEventId(failedEventId, 10)).toHaveLength(0);
  });

  it('crops timestamped binary frames and fetches Frigate cropped snapshots via FrigateMediaAdapter', async () => {
    const nowSec = Date.now() / 1000;
    const header = Buffer.from(
      JSON.stringify({
        schemaVersion: 1,
        cameraSlug: 'media_cam_a',
        sourceSessionId: 'session-media',
        frameId: randomUUID(),
        frameTimestamp: nowSec,
        frameWidth: 120,
        frameHeight: 80,
        persons: [
          {
            trackId: 'person-1',
            observedAt: nowSec,
            boundingBox: { x: 0.2, y: 0.1, width: 0.5, height: 0.8 },
          },
        ],
      }),
    );
    const len = Buffer.alloc(4);
    len.writeUInt32BE(header.length);
    const envelope = Buffer.concat([len, header, jpegBytes]);

    const accepted = frigateAdapter.acceptTimestampedFrame(envelope, nowSec * 1000);
    expect(accepted?.header.cameraSlug).toBe('media_cam_a');

    const crop = await frigateAdapter.getTimestampedPersonCrop(
      'media_cam_a',
      'person-1',
      nowSec * 1000,
    );
    expect(crop).not.toBeNull();
    const meta = await sharp(crop!).metadata();
    expect(meta.format).toBe('png');
    expect(meta.width).toBeGreaterThan(0);

    frigateSnapshotStatus = 200;
    expect(await frigateAdapter.getCroppedSnapshot('track-ok')).toEqual(jpegBytes);
    frigateSnapshotStatus = 404;
    expect(await frigateAdapter.getCroppedSnapshot('track-404')).toBeNull();
  });
});
