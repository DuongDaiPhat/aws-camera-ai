import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { Pool } from 'pg';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { AiResultOutboxService } from '../../../src/ai-results/ai-result-outbox.service';
import { AiResultValidator } from '../../../src/ai-results/ai-result.validator';
import { AiResultsRepository } from '../../../src/ai-results/ai-results.repository';
import { AiResultsService } from '../../../src/ai-results/ai-results.service';
import { CloudQueueService } from '../../../src/cloud-queue/cloud-queue.service';
import type { Envelope } from '../../../src/cloud-queue/queue-contract';
import { NotificationCloudService } from '../../../src/notification-cloud/notification-cloud.service';
import { DatabaseService } from '../../../src/database/database.service';
import { KnownFacesRepository } from '../../../src/known-faces/known-faces.repository';
import { FrigateMediaAdapter } from '../../../src/media/frigate-media.adapter';
import { IStorageService, S3_EXPIRE_7D_TAG } from '../../../src/storage/storage.interface';

jest.setTimeout(180000);
describe('cloud queue PostgreSQL migration and atomic intent', () => {
  let container: StartedTestContainer | undefined;
  let pool: Pool;
  const owner = randomUUID(),
    device = randomUUID(),
    camera = randomUUID();
  beforeAll(async () => {
    container = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({ POSTGRES_USER: 'test', POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();
    pool = new Pool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      user: 'test',
      password: 'test',
      database: 'test',
    });
    const dir = resolve(__dirname, '../../../../../db/migrations');
    for (const file of readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort())
      await pool.query(readFileSync(resolve(dir, file), 'utf8'));
    await pool.query(
      `INSERT INTO users(id,email,password_hash,full_name,role) VALUES($1,'cloud@example.test','hash','Cloud','ADMIN')`,
      [owner],
    );
    await pool.query(
      `INSERT INTO devices(id,owner_user_id,name,status) VALUES($1,$2,'cloud','ONLINE')`,
      [device, owner],
    );
    await pool.query(
      `INSERT INTO cameras(id,device_id,name,slug,rtsp_url) VALUES($1,$2,'cloud','cloud','rtsp://example.test/cloud')`,
      [camera, device],
    );
  });
  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });
  async function insertEvent(id: string) {
    await pool.query(
      `INSERT INTO events(id,camera_id,event_type,priority,detected_at,track_id) VALUES($1,$2,'PERSON_DETECTED','P2',now(),$3)`,
      [id, camera, id],
    );
  }
  it('local event does not create a cloud job', async () => {
    const id = randomUUID();
    await insertEvent(id);
    expect(
      (await pool.query('SELECT * FROM cloud_jobs WHERE event_id=$1', [id])).rows,
    ).toHaveLength(0);
  });
  it('0024 drops automatic cloud_face_intent trigger on raw INSERT into events', async () => {
    await pool.query("UPDATE cloud_transport_mode SET mode='sqs'");
    const id = randomUUID();
    await insertEvent(id);
    expect(
      (await pool.query('SELECT * FROM cloud_jobs WHERE event_id=$1', [id])).rows,
    ).toHaveLength(0);

    const triggerCheck = await pool.query(
      `SELECT 1 FROM pg_trigger WHERE tgname = 'cloud_face_intent' AND NOT tgisinternal`,
    );
    expect(triggerCheck.rows).toHaveLength(0);
  });
  it('enqueueFaceJob enforces (event_id, revision) uniqueness while allowing revision 2', async () => {
    await pool.query("UPDATE cloud_transport_mode SET mode='sqs'");
    await pool.query(
      `INSERT INTO cloud_face_collections(owner_user_id,collection_id,version)
       VALUES($1,$2,1)
       ON CONFLICT(owner_user_id) DO UPDATE SET collection_id=EXCLUDED.collection_id,version=1`,
      [owner, `camerai-s4-dev-owner-${owner}`],
    );

    const eventId = randomUUID();
    await insertEvent(eventId);
    const storage = {
      upload: jest.fn(async (key: string) => ({
        bucket: 'test-bucket',
        key,
        sizeBytes: 4,
        contentType: 'image/jpeg',
      })),
    };
    const queues = new CloudQueueService(
      new ConfigService({
        FACE_JOB_TRANSPORT: 'sqs',
        APPLICATION_RESULTS_CONSUMER_ENABLED: 'true',
        AWS_REGION: 'ap-southeast-1',
        STORAGE_PROVIDER: 's3',
        S3_BUCKET: 'test-bucket',
        FACE_JOBS_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/face',
        NOTIFICATION_JOBS_QUEUE_URL:
          'https://sqs.ap-southeast-1.amazonaws.com/123456789012/notification',
        APPLICATION_RESULTS_QUEUE_URL:
          'https://sqs.ap-southeast-1.amazonaws.com/123456789012/results',
      }),
      new DatabaseService(pool),
      {} as FrigateMediaAdapter,
      storage as unknown as IStorageService,
      { submit: jest.fn() } as unknown as AiResultsService,
      {} as NotificationCloudService,
    );

    const rev1 = await queues.enqueueFaceJob({
      eventId,
      cameraId: camera,
      ownerScopeId: owner,
      trackId: eventId,
      sourceSessionId: 'cloud:1700000000.000000',
      revision: 1,
      imageBuffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });
    expect(rev1).toMatchObject({ created: true, status: 'PENDING' });
    expect(storage.upload).toHaveBeenCalledWith(
      `owners/${owner}/cameras/${camera}/events/${eventId}/face/${rev1.jobId}.jpg`,
      expect.any(Buffer),
      'image/jpeg',
      { tags: S3_EXPIRE_7D_TAG },
    );

    // Duplicate (event_id, revision=1) is ignored idempotently via ON CONFLICT DO NOTHING.
    const dupRev1 = await queues.enqueueFaceJob({
      eventId,
      cameraId: camera,
      ownerScopeId: owner,
      trackId: eventId,
      sourceSessionId: 'cloud:1700000000.000000',
      revision: 1,
      imageBuffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });
    expect(dupRev1).toEqual({ created: false, jobId: null, status: null });

    // Revision 2 for the same event_id is allowed!
    const rev2 = await queues.enqueueFaceJob({
      eventId,
      cameraId: camera,
      ownerScopeId: owner,
      trackId: eventId,
      sourceSessionId: 'cloud:1700000000.000000',
      revision: 2,
      imageBuffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });
    expect(rev2).toMatchObject({ created: true, status: 'PENDING' });
    expect(rev2.jobId).not.toBe(rev1.jobId);

    const rows = await pool.query(
      'SELECT id, revision, status FROM cloud_jobs WHERE event_id=$1 ORDER BY revision ASC',
      [eventId],
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows[0]).toMatchObject({ id: rev1.jobId, revision: 1, status: 'PENDING' });
    expect(rows.rows[1]).toMatchObject({ id: rev2.jobId, revision: 2, status: 'PENDING' });

    const ctx = await queues.faceContext(rev2.jobId!);
    expect(ctx.envelope.payload.revision).toBe(2);
    expect(ctx.collection_face_count).toBe(0);
  });

  it('0023 migration allows valid environment collection prefixes and enforces per-owner scope', async () => {
    for (const prefix of [
      'camerai-s4-dev-owner-',
      'argusai-staging-owner-',
      'argusai-production-owner-',
    ]) {
      await pool.query(
        `INSERT INTO cloud_face_collections (owner_user_id, collection_id, version)
         VALUES ($1, $2, 1)
         ON CONFLICT (owner_user_id) DO UPDATE SET collection_id = EXCLUDED.collection_id, version = cloud_face_collections.version + 1`,
        [owner, `${prefix}${owner}`],
      );
    }

    await expect(
      pool.query(`UPDATE cloud_face_collections SET collection_id = $2 WHERE owner_user_id = $1`, [
        owner,
        `invalid-prefix-${owner}`,
      ]),
    ).rejects.toThrow();

    await expect(
      pool.query(`UPDATE cloud_face_collections SET collection_id = $2 WHERE owner_user_id = $1`, [
        owner,
        `argusai-staging-owner-${randomUUID()}`,
      ]),
    ).rejects.toThrow();
  });

  it('persists Rekognition enrollment mappings and increments collection version on create/update/remove', async () => {
    const repo = new KnownFacesRepository(new DatabaseService(pool));
    const collectionId = `argusai-staging-owner-${owner}`;
    const before = await pool.query<{ version: number }>(
      'SELECT version FROM cloud_face_collections WHERE owner_user_id = $1',
      [owner],
    );
    const startVersion = before.rows[0]?.version ?? 0;

    const knownFaceId = await repo.createRekognition(
      owner,
      { personName: 'Staging Member', relationship: 'Family' },
      {
        collectionId,
        faceIds: ['rek-int-face-1', 'rek-int-face-2'],
        modelVersion: 'rekognition-7.0',
        sourceImageCount: 2,
      },
    );

    const listed = await repo.list(owner);
    const created = listed.find((item) => item.id === knownFaceId);
    expect(created).toMatchObject({
      provider: 'REKOGNITION',
      recognitionStatus: 'READY',
      sourceImageCount: 2,
    });

    const afterCreate = await pool.query<{ version: number }>(
      'SELECT version FROM cloud_face_collections WHERE owner_user_id = $1',
      [owner],
    );
    expect(afterCreate.rows[0]?.version).toBe(startVersion + 1);

    const mappings = await pool.query<{ face_id: string }>(
      'SELECT face_id FROM cloud_face_mappings WHERE owner_user_id = $1 AND known_face_id = $2 ORDER BY face_id',
      [owner, knownFaceId],
    );
    expect(mappings.rows.map((row) => row.face_id)).toEqual(['rek-int-face-1', 'rek-int-face-2']);

    await repo.update(owner, knownFaceId, { personName: 'Staging Member Renamed' }, owner);
    const afterUpdate = await pool.query<{ version: number }>(
      'SELECT version FROM cloud_face_collections WHERE owner_user_id = $1',
      [owner],
    );
    expect(afterUpdate.rows[0]?.version).toBe(startVersion + 2);

    await repo.removeRekognition(owner, knownFaceId, collectionId, '127.0.0.1', 'jest');
    const afterDelete = await pool.query<{ version: number }>(
      'SELECT version FROM cloud_face_collections WHERE owner_user_id = $1',
      [owner],
    );
    expect(afterDelete.rows[0]?.version).toBe(startVersion + 3);
    expect(
      (
        await pool.query('SELECT * FROM cloud_face_mappings WHERE known_face_id = $1', [
          knownFaceId,
        ])
      ).rows,
    ).toHaveLength(0);
  });

  function buildFaceSqsService(useRealAiService = false): {
    queues: CloudQueueService;
    sqsSend: jest.Mock;
  } {
    const storage = {
      upload: jest.fn(async (key: string) => ({
        bucket: 'test-bucket',
        key,
        sizeBytes: 4,
        contentType: 'image/jpeg',
      })),
    };
    const db = new DatabaseService(pool);
    const aiService = useRealAiService
      ? new AiResultsService(
          new AiResultValidator(
            new ConfigService({
              AI_RESULT_MAX_ITEMS: '20',
              AI_RESULT_MAX_METADATA_BYTES: '16384',
              AI_RESULT_MAX_METADATA_DEPTH: '5',
              AI_RESULT_MAX_FUTURE_SECONDS: '300',
            }),
          ),
          new AiResultsRepository(db),
          {
            dispatchAvailable: jest.fn().mockResolvedValue(undefined),
          } as unknown as AiResultOutboxService,
        )
      : ({ submit: jest.fn() } as unknown as AiResultsService);

    const queues = new CloudQueueService(
      new ConfigService({
        FACE_JOB_TRANSPORT: 'sqs',
        APPLICATION_RESULTS_CONSUMER_ENABLED: 'true',
        AWS_REGION: 'ap-southeast-1',
        STORAGE_PROVIDER: 's3',
        S3_BUCKET: 'test-bucket',
        FACE_PROVIDER: 'rekognition',
        REKOGNITION_COLLECTION_PREFIX: 'argusai-staging-owner-',
        FACE_JOBS_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/face',
        NOTIFICATION_JOBS_QUEUE_URL:
          'https://sqs.ap-southeast-1.amazonaws.com/123456789012/notification',
        APPLICATION_RESULTS_QUEUE_URL:
          'https://sqs.ap-southeast-1.amazonaws.com/123456789012/results',
      }),
      db,
      {} as FrigateMediaAdapter,
      storage as unknown as IStorageService,
      aiService,
      {} as NotificationCloudService,
    );
    const sqsSend = jest.fn().mockResolvedValue({});
    Object.assign(queues, { sqs: { send: sqsSend, destroy: jest.fn() } });
    return { queues, sqsSend };
  }

  function makeFaceResultEnvelope(
    jobEnvelope: Awaited<ReturnType<CloudQueueService['faceContext']>>['envelope'],
    personStatus: 'UNKNOWN' | 'UNDETERMINED' = 'UNKNOWN',
  ): Envelope {
    const p = jobEnvelope.payload;
    return {
      schemaVersion: 1,
      type: 'face.result',
      messageId: p.resultId,
      correlationId: p.eventId,
      occurredAt: new Date().toISOString(),
      payload: {
        jobId: p.jobId,
        ownerScopeId: p.ownerScopeId,
        cameraId: p.cameraId,
        body: {
          schemaVersion: 1,
          resultId: p.resultId,
          requestId: randomUUID(),
          eventId: p.eventId,
          observationId: p.observationId,
          revision: p.revision,
          module: 'M1_FACE',
          modelVersion: 'rekognition-7.0',
          processedAt: new Date().toISOString(),
          personStatus,
          matchedKnownFaceId: null,
          collectionVersion: p.collectionVersion,
          results: [
            {
              module: 'M1_FACE',
              label: personStatus,
              confidence: personStatus === 'UNKNOWN' ? 0.3 : null,
              boundingBox: null,
              metadata: {
                sourceSessionId: p.sourceSessionId,
                similarity: personStatus === 'UNKNOWN' ? 0.7 : null,
                thresholdUsed: 0.9,
                confidencePolicyVersion: 'rekognition-normalized-v1',
                provider: 'rekognition',
                fellBackToLocal: false,
                qualityReason: personStatus === 'UNDETERMINED' ? 'NO_FACE_DETECTED' : null,
                collectionVersion: p.collectionVersion,
              },
            },
          ],
          error: null,
        },
      },
    };
  }

  it('dispatchOne() defers Face SQS preparation when collection registry is missing and marks FAILED after 5 retry attempts', async () => {
    await pool.query("UPDATE cloud_transport_mode SET mode='sqs'");
    await pool.query(
      "UPDATE cloud_jobs SET status = 'SENT' WHERE status IN ('PREPARING', 'PENDING')",
    );
    const isolatedOwner = randomUUID();
    const isolatedDevice = randomUUID();
    const isolatedCamera = randomUUID();
    const isolatedEvent = randomUUID();

    await pool.query(
      `INSERT INTO users(id,email,password_hash,full_name,role) VALUES($1,$2,'hash','No Collection','ADMIN')`,
      [isolatedOwner, `nocoll-${isolatedOwner}@example.test`],
    );
    await pool.query(
      `INSERT INTO devices(id,owner_user_id,name,status) VALUES($1,$2,'nocoll-dev','ONLINE')`,
      [isolatedDevice, isolatedOwner],
    );
    await pool.query(
      `INSERT INTO cameras(id,device_id,name,slug,rtsp_url) VALUES($1,$2,'nocoll','nocoll_cam','rtsp://example.test/nocoll')`,
      [isolatedCamera, isolatedDevice],
    );
    await pool.query(
      `INSERT INTO events(id,camera_id,event_type,priority,detected_at,track_id) VALUES($1,$2,'PERSON_DETECTED','P2',now(),$3)`,
      [isolatedEvent, isolatedCamera, isolatedEvent],
    );

    const { queues, sqsSend } = buildFaceSqsService();
    const enqueued = await queues.enqueueFaceJob({
      eventId: isolatedEvent,
      cameraId: isolatedCamera,
      ownerScopeId: isolatedOwner,
      trackId: isolatedEvent,
      sourceSessionId: 'nocoll_cam:1700000000.000000',
      revision: 1,
    });
    expect(enqueued).toMatchObject({ created: true, status: 'PREPARING' });

    await queues.dispatchOne();
    const afterFirstTry = await pool.query<{
      status: string;
      attempts: number;
      last_error: string;
    }>('SELECT status, attempts, last_error FROM cloud_jobs WHERE id = $1', [enqueued.jobId]);
    expect(afterFirstTry.rows[0]).toEqual({
      status: 'PREPARING',
      attempts: 1,
      last_error: 'Face collection registry missing',
    });
    expect(sqsSend).not.toHaveBeenCalled();

    // Advance to attempts=4 and make job immediately eligible -> 5th attempt marks FAILED
    await pool.query(
      `UPDATE cloud_jobs SET attempts = 4, available_at = now() - interval '1 second' WHERE id = $1`,
      [enqueued.jobId],
    );
    await queues.dispatchOne();
    const afterMaxRetries = await pool.query<{
      status: string;
      attempts: number;
      last_error: string;
    }>('SELECT status, attempts, last_error FROM cloud_jobs WHERE id = $1', [enqueued.jobId]);
    expect(afterMaxRetries.rows[0]).toEqual({
      status: 'FAILED',
      attempts: 5,
      last_error: 'Face collection registry missing',
    });
    expect(sqsSend).not.toHaveBeenCalled();
  });

  it('cacheFaceResult() enforces first-writer-wins via COALESCE(cached_result, ...)', async () => {
    await pool.query("UPDATE cloud_transport_mode SET mode='sqs'");
    await pool.query(
      `INSERT INTO cloud_face_collections(owner_user_id,collection_id,version)
       VALUES($1,$2,1)
       ON CONFLICT(owner_user_id) DO UPDATE SET collection_id=EXCLUDED.collection_id`,
      [owner, `argusai-staging-owner-${owner}`],
    );

    const eventId = randomUUID();
    await insertEvent(eventId);
    const { queues } = buildFaceSqsService();
    const enqueued = await queues.enqueueFaceJob({
      eventId,
      cameraId: camera,
      ownerScopeId: owner,
      trackId: eventId,
      sourceSessionId: 'cloud:1700000001.000000',
      revision: 1,
      imageBuffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });
    const ctx = await queues.faceContext(enqueued.jobId!);

    const firstWriter = makeFaceResultEnvelope(ctx.envelope, 'UNKNOWN');
    const secondWriter = makeFaceResultEnvelope(ctx.envelope, 'UNDETERMINED');

    const cached1 = await queues.cacheFaceResult(enqueued.jobId!, firstWriter);
    const cached2 = await queues.cacheFaceResult(enqueued.jobId!, secondWriter);
    expect(cached1).toEqual(firstWriter);
    expect(cached2).toEqual(firstWriter);

    const row = await pool.query<{ cached_result: Envelope }>(
      'SELECT cached_result FROM cloud_jobs WHERE id = $1',
      [enqueued.jobId],
    );
    expect(row.rows[0]?.cached_result).toEqual(firstWriter);
  });

  it('applyResult() persists cloud_result_receipts, ignores identical replay, and rejects receipt conflict or tampered worker result', async () => {
    await pool.query("UPDATE cloud_transport_mode SET mode='sqs'");
    await pool.query(
      `INSERT INTO cloud_face_collections(owner_user_id,collection_id,version)
       VALUES($1,$2,1)
       ON CONFLICT(owner_user_id) DO UPDATE SET collection_id=EXCLUDED.collection_id`,
      [owner, `argusai-staging-owner-${owner}`],
    );

    const eventId = randomUUID();
    await insertEvent(eventId);
    const { queues } = buildFaceSqsService(true);
    const enqueued = await queues.enqueueFaceJob({
      eventId,
      cameraId: camera,
      ownerScopeId: owner,
      trackId: eventId,
      sourceSessionId: 'cloud:1700000002.000000',
      revision: 1,
      imageBuffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });
    const ctx = await queues.faceContext(enqueued.jobId!);

    const durableResult = makeFaceResultEnvelope(ctx.envelope, 'UNKNOWN');
    await queues.cacheFaceResult(enqueued.jobId!, durableResult);

    // Tampered envelope differs from durable cached_result -> rejected before recording receipt
    const tamperedResult = makeFaceResultEnvelope(ctx.envelope, 'UNDETERMINED');
    await expect(queues.applyResult(tamperedResult)).rejects.toThrow(
      'Result differs from durable worker result',
    );

    // Legitimate durable result -> ACCEPTED + persisted to cloud_result_receipts & events
    await queues.applyResult(durableResult);
    const receiptRows = await pool.query<{ id: string; disposition: string }>(
      'SELECT id, disposition FROM cloud_result_receipts WHERE job_id = $1',
      [enqueued.jobId],
    );
    expect(receiptRows.rows).toEqual([{ id: durableResult.messageId, disposition: 'ACCEPTED' }]);

    const eventRow = await pool.query<{ person_status: string; ai_label: string }>(
      'SELECT person_status, ai_label FROM events WHERE id = $1',
      [eventId],
    );
    expect(eventRow.rows[0]).toEqual({ person_status: 'UNKNOWN', ai_label: 'UNKNOWN' });

    // Identical replay -> idempotent no-op
    await expect(queues.applyResult(durableResult)).resolves.toBeUndefined();
    const afterReplay = await pool.query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM cloud_result_receipts WHERE job_id = $1',
      [enqueued.jobId],
    );
    expect(afterReplay.rows[0]?.count).toBe(1);

    // Same messageId with altered payload -> Result ID payload conflict
    const conflictingReplay: Envelope = {
      ...durableResult,
      occurredAt: new Date(Date.now() + 60_000).toISOString(),
    };
    await expect(queues.applyResult(conflictingReplay)).rejects.toThrow(
      'Result ID payload conflict',
    );
  });
});
