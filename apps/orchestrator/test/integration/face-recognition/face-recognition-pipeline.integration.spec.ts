import { randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ConfigService } from '@nestjs/config';
import type { Job, Queue } from 'bullmq';
import { Pool } from 'pg';
import sharp from 'sharp';
import { GenericContainer, StartedTestContainer, Wait } from 'testcontainers';
import { AiResultOutboxService } from '../../../src/ai-results/ai-result-outbox.service';
import { AiResultValidator } from '../../../src/ai-results/ai-result.validator';
import { AiResultsRepository } from '../../../src/ai-results/ai-results.repository';
import { AiResultsService } from '../../../src/ai-results/ai-results.service';
import { CloudQueueService } from '../../../src/cloud-queue/cloud-queue.service';
import type { Envelope, FaceJobEnvelope } from '../../../src/cloud-queue/queue-contract';
import { DatabaseService } from '../../../src/database/database.service';
import {
  type CameraRecord,
  type EventRecord,
  EventsRepository,
} from '../../../src/events/events.repository';
import {
  type FaceAssessResponse,
  FaceQualityGateClient,
} from '../../../src/face-recognition/face-quality-gate.client';
import { FaceRecognitionCoordinatorService } from '../../../src/face-recognition/face-recognition-coordinator.service';
import {
  FaceRecognitionWorker,
  type MatchFaceJob,
} from '../../../src/face-recognition/face-recognition.worker';
import {
  decodeEmbeddingBase64,
  FaceSessionCacheService,
} from '../../../src/face-recognition/face-session-cache.service';
import { TrackIdentityStateService } from '../../../src/face-recognition/track-identity-state.service';
import type { FrigateEventAfterDto } from '../../../src/ingestion/dto/frigate-event.dto';
import { KnownFacesRepository } from '../../../src/known-faces/known-faces.repository';
import type { FrigateMediaAdapter } from '../../../src/media/frigate-media.adapter';
import type { NotificationCloudService } from '../../../src/notification-cloud/notification-cloud.service';
import type { IStorageService } from '../../../src/storage/storage.interface';

const POSTGRES_PORT = 5432;
const CONTAINER_STARTUP_TIMEOUT_MS = 120_000;
const TEST_BUCKET = 'face-int-test-bucket';

interface SeedContext {
  ownerId: string;
  deviceId: string;
  cameraId: string;
  cameraSlug: string;
  camera: CameraRecord;
}

async function runMigrations(pool: Pool): Promise<void> {
  const migrationsDirectory = resolve(__dirname, '../../../../../db/migrations');
  const migrationFiles = (await readdir(migrationsDirectory))
    .filter((fileName) => fileName.endsWith('.sql'))
    .sort();
  for (const migrationFile of migrationFiles) {
    await pool.query(await readFile(resolve(migrationsDirectory, migrationFile), 'utf8'));
  }
}

function makeUnitEmbeddingBase64(dim = 8, hotIndex = 0): string {
  const buf = Buffer.alloc(dim * 4);
  buf.writeFloatLE(1.0, hotIndex * 4);
  return buf.toString('base64');
}

function makeLocalEmbeddingBuffer(dim = 8, hotIndex = 0): Buffer {
  const buf = Buffer.alloc(dim * 4);
  buf.writeFloatLE(1.0, hotIndex * 4);
  return buf;
}

function makeAssessResponse(qualityScore: number, embeddingBase64: string): FaceAssessResponse {
  return {
    passed: true,
    qualityScore,
    faceCount: 1,
    rejectionReason: null,
    metrics: {
      faceWidthPx: 110,
      faceHeightPx: 110,
      detectionScore: 0.96,
      sharpness: 60,
      normalizedSharpness: 25,
      poseYawRatio: 0.05,
      posePitchRatio: 0.05,
    },
    boundingBox: { x: 0.25, y: 0.1, width: 0.5, height: 0.5 },
    embeddingBase64,
    embeddingDim: 8,
    modelVersion: 'yunet-2023mar-w600k-r50',
    gateStatus: 'READY',
  };
}

function buildFaceResultEnvelope(input: {
  jobEnvelope: FaceJobEnvelope;
  personStatus: 'KNOWN' | 'UNKNOWN' | 'UNDETERMINED';
  matchedKnownFaceId: string | null;
  similarity: number | null;
  confidence: number | null;
  qualityReason?: string | null;
}): Envelope {
  const p = input.jobEnvelope.payload;
  const nowIso = new Date().toISOString();
  return {
    schemaVersion: 1,
    type: 'face.result',
    messageId: p.resultId,
    correlationId: p.eventId,
    occurredAt: nowIso,
    payload: {
      jobId: p.jobId,
      ownerScopeId: p.ownerScopeId,
      cameraId: p.cameraId,
      body: {
        schemaVersion: 1,
        resultId: p.resultId,
        requestId: p.jobId,
        eventId: p.eventId,
        observationId: p.observationId,
        revision: p.revision,
        module: 'M1_FACE',
        modelVersion: 'rekognition-7.0',
        processedAt: nowIso,
        personStatus: input.personStatus,
        matchedKnownFaceId: input.matchedKnownFaceId,
        collectionVersion: p.collectionVersion,
        results: [
          {
            module: 'M1_FACE',
            label: input.personStatus,
            confidence: input.confidence,
            boundingBox: null,
            metadata: {
              sourceSessionId: p.sourceSessionId,
              similarity: input.similarity,
              confidencePolicyVersion: 'rekognition-normalized-v1',
              provider: 'rekognition',
              collectionVersion: p.collectionVersion,
              fellBackToLocal: false,
              thresholdUsed: 0.9,
              ...(input.qualityReason !== undefined ? { qualityReason: input.qualityReason } : {}),
            },
          },
        ],
        error: null,
      },
    },
  };
}

describe('Face Recognition Layer 1-4 -> CloudQueue/Local -> PostgreSQL Integration', () => {
  jest.setTimeout(CONTAINER_STARTUP_TIMEOUT_MS);

  let container: StartedTestContainer;
  let pool: Pool;
  let db: DatabaseService;
  let eventsRepository: EventsRepository;
  let aiResultsRepository: AiResultsRepository;
  let aiResultsService: AiResultsService;
  let knownFacesRepository: KnownFacesRepository;
  let sampleCropJpeg: Buffer;
  let seed: SeedContext;

  const activeCoordinators: FaceRecognitionCoordinatorService[] = [];
  const activeQueues: CloudQueueService[] = [];

  beforeAll(async () => {
    container = await new GenericContainer('postgres:16-alpine')
      .withEnvironment({
        POSTGRES_DB: 'camerai_face_test',
        POSTGRES_USER: 'camerai_face_test',
        POSTGRES_PASSWORD: 'camerai_face_password',
      })
      .withExposedPorts(POSTGRES_PORT)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .withStartupTimeout(CONTAINER_STARTUP_TIMEOUT_MS)
      .start();

    pool = new Pool({
      host: container.getHost(),
      port: container.getMappedPort(POSTGRES_PORT),
      database: 'camerai_face_test',
      user: 'camerai_face_test',
      password: 'camerai_face_password',
      max: 5,
    });

    await runMigrations(pool);
    db = new DatabaseService(pool);
    eventsRepository = new EventsRepository(pool);
    aiResultsRepository = new AiResultsRepository(db);
    aiResultsService = new AiResultsService(
      new AiResultValidator(
        new ConfigService({
          AI_RESULT_MAX_ITEMS: '20',
          AI_RESULT_MAX_METADATA_BYTES: '16384',
          AI_RESULT_MAX_METADATA_DEPTH: '5',
          AI_RESULT_MAX_FUTURE_SECONDS: '300',
        }),
      ),
      aiResultsRepository,
      {
        dispatchAvailable: jest.fn().mockResolvedValue(undefined),
      } as unknown as AiResultOutboxService,
    );
    knownFacesRepository = new KnownFacesRepository(db);

    sampleCropJpeg = await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 120, g: 160, b: 200 } },
    })
      .jpeg()
      .toBuffer();
  });

  beforeEach(async () => {
    await pool.query(
      `DELETE FROM cloud_result_receipts;
       DELETE FROM cloud_jobs;
       DELETE FROM cloud_face_mappings;
       DELETE FROM cloud_face_collections;
       DELETE FROM face_collection_sync;
       DELETE FROM household_ai_module_settings;
       DELETE FROM event_ai_result_receipts;
       DELETE FROM outbox_messages;
       DELETE FROM events;
       DELETE FROM known_faces;
       DELETE FROM zones;
       DELETE FROM cameras;
       DELETE FROM devices;
       DELETE FROM users;
       UPDATE cloud_transport_mode SET mode = 'bullmq', notification_driver = 'local';`,
    );

    const ownerId = randomUUID();
    const deviceId = randomUUID();
    const cameraId = randomUUID();
    const cameraSlug = 'cam_face_int';

    await pool.query(
      `INSERT INTO users (id, email, password_hash, full_name, role)
       VALUES ($1, $2, $3, $4, 'ADMIN');`,
      [ownerId, `face-${ownerId}@example.test`, 'hash', 'Face Integration Owner'],
    );
    await pool.query(
      `INSERT INTO devices (id, owner_user_id, name, status)
       VALUES ($1, $2, $3, 'ONLINE');`,
      [deviceId, ownerId, 'Face Gateway'],
    );
    await pool.query(
      `INSERT INTO cameras (id, device_id, name, slug, rtsp_url)
       VALUES ($1, $2, $3, $4, $5);`,
      [cameraId, deviceId, 'Cửa chính', cameraSlug, 'rtsp://mediamtx:8554/cam_face_int'],
    );

    const camera = await eventsRepository.findCameraBySlug(cameraSlug);
    if (!camera) throw new Error('Failed to load seeded camera');
    seed = { ownerId, deviceId, cameraId, cameraSlug, camera };
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    while (activeCoordinators.length > 0) {
      activeCoordinators.pop()?.onModuleDestroy();
    }
    while (activeQueues.length > 0) {
      await activeQueues.pop()?.onModuleDestroy();
    }
  });

  afterAll(async () => {
    await pool?.end();
    await container?.stop();
  });

  async function createPersonEvent(trackId: string): Promise<EventRecord> {
    const created = await eventsRepository.createEvent({
      cameraId: seed.cameraId,
      zoneId: null,
      eventType: 'PERSON_DETECTED',
      priority: 'P3',
      source: 'FRIGATE',
      trackId,
      dedupKey: `frigate:${seed.cameraSlug}:${trackId}`,
      detectionConfidence: 0.92,
      detectedAt: new Date(),
    });
    if (!created) throw new Error('Expected created event');
    return created;
  }

  function makeFrigateAfter(trackId: string, startTime = 1700000100): FrigateEventAfterDto {
    return {
      id: trackId,
      camera: seed.cameraSlug,
      frame_time: startTime + 0.5,
      label: 'person',
      score: 0.93,
      box: [0.1, 0.2, 0.8, 0.5],
      start_time: startTime,
    };
  }

  interface TestHarness {
    config: ConfigService;
    storage: { upload: jest.Mock };
    media: FrigateMediaAdapter;
    cloudQueue: CloudQueueService | undefined;
    faceQueue: Queue<MatchFaceJob>;
    stateService: TrackIdentityStateService;
    sessionCache: FaceSessionCacheService;
    coordinator: FaceRecognitionCoordinatorService;
  }

  function buildHarness(overrides: Record<string, string> = {}): TestHarness {
    const mode = overrides.FACE_JOB_TRANSPORT ?? 'sqs';
    const provider = overrides.FACE_PROVIDER ?? (mode === 'sqs' ? 'rekognition' : 'local');
    const config = new ConfigService({
      FACE_JOB_TRANSPORT: mode,
      FACE_PROVIDER: provider,
      REKOGNITION_COLLECTION_PREFIX: 'argusai-staging-owner-',
      APPLICATION_RESULTS_CONSUMER_ENABLED: 'true',
      AWS_REGION: 'ap-southeast-1',
      STORAGE_PROVIDER: mode === 'sqs' ? 's3' : 'minio',
      S3_BUCKET: TEST_BUCKET,
      FACE_JOBS_QUEUE_URL: 'https://sqs.ap-southeast-1.amazonaws.com/123456789012/face',
      NOTIFICATION_JOBS_QUEUE_URL:
        'https://sqs.ap-southeast-1.amazonaws.com/123456789012/notification',
      APPLICATION_RESULTS_QUEUE_URL:
        'https://sqs.ap-southeast-1.amazonaws.com/123456789012/results',
      AI_SERVICE_URL: 'http://127.0.0.1:8000',
      AI_INTERNAL_TOKEN: 'test-internal-token',
      FACE_TRACK_OPTIMIZATION_ENABLED: 'true',
      FACE_QUALITY_GATE_ENABLED: 'true',
      FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'true',
      FACE_BEST_SHOT_EARLY_DISPATCH_SCORE: '0.85',
      FACE_MIN_SAMPLE_INTERVAL_MS: '0',
      FACE_UNDETERMINED_RETRY_COOLDOWN_MS: '0',
      FACE_UNDETERMINED_MAX_RETRIES: '2',
      ...overrides,
    });

    const storage = {
      upload: jest.fn(async (key: string) => ({
        bucket: TEST_BUCKET,
        key,
        sizeBytes: sampleCropJpeg.length,
        contentType: 'image/jpeg',
      })),
    };
    const media = {
      getTimestampedPersonContext: jest.fn().mockReturnValue(null),
      getTimestampedFrameTime: jest.fn().mockImplementation(() => Date.now()),
      getTimestampedPersonCrop: jest.fn().mockResolvedValue(sampleCropJpeg),
      getRecognitionHead: jest.fn(async (buf: Buffer) => ({
        imageBuffer: buf,
        heightFraction: 1,
      })),
      getCroppedSnapshot: jest.fn().mockResolvedValue(sampleCropJpeg),
    } as unknown as FrigateMediaAdapter;

    const cloudQueue =
      mode === 'sqs'
        ? new CloudQueueService(
            config,
            db,
            media,
            storage as unknown as IStorageService,
            aiResultsService,
            {} as NotificationCloudService,
          )
        : undefined;
    if (cloudQueue) activeQueues.push(cloudQueue);

    const faceQueue = {
      add: jest.fn().mockResolvedValue({ id: 'bull-job-1' }),
    } as unknown as Queue<MatchFaceJob>;

    const stateService = new TrackIdentityStateService(config);
    const sessionCache = new FaceSessionCacheService(config);
    const qualityGateClient = new FaceQualityGateClient(config);

    const coordinator = new FaceRecognitionCoordinatorService(
      config,
      stateService,
      sessionCache,
      qualityGateClient,
      media,
      aiResultsService,
      eventsRepository,
      db,
      cloudQueue,
      faceQueue,
    );
    activeCoordinators.push(coordinator);

    return {
      config,
      storage,
      media,
      cloudQueue,
      faceQueue,
      stateService,
      sessionCache,
      coordinator,
    };
  }

  it('FR-INT-01: Coordinator -> CloudQueueService -> faceContext -> cacheFaceResult -> applyResult updates events & populates SessionCache', async () => {
    await pool.query("UPDATE cloud_transport_mode SET mode = 'sqs'");
    const knownFaceId = await knownFacesRepository.createRekognition(
      seed.ownerId,
      { personName: 'Nguyen Van A', relationship: 'Family' },
      {
        collectionId: `argusai-staging-owner-${seed.ownerId}`,
        faceIds: ['rek-face-001'],
        modelVersion: 'rekognition-7.0',
        sourceImageCount: 1,
      },
    );

    const event = await createPersonEvent('track-fr-01');
    const embeddingB64 = makeUnitEmbeddingBase64(8, 2);
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => makeAssessResponse(0.94, embeddingB64),
    } as Response);

    const { coordinator, cloudQueue, storage, stateService, sessionCache } = buildHarness();
    if (!cloudQueue) throw new Error('Expected CloudQueueService');

    await coordinator.handleTrackEvent({
      messageType: 'new',
      event,
      after: makeFrigateAfter('track-fr-01'),
      isCreated: true,
      camera: seed.camera,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(storage.upload).toHaveBeenCalledTimes(1);

    const jobs = await pool.query<{ id: string; status: string; revision: number }>(
      `SELECT id, status, revision FROM cloud_jobs WHERE event_id = $1`,
      [event.id],
    );
    expect(jobs.rows).toHaveLength(1);
    expect(jobs.rows[0]).toMatchObject({ status: 'PENDING', revision: 1 });
    const jobId = jobs.rows[0]!.id;

    const context = await cloudQueue.faceContext(jobId);
    expect(context.collection_face_count).toBe(1);
    expect(context.mappings).toEqual({ 'rek-face-001': knownFaceId });
    expect(context.envelope.payload.collectionVersion).toBe(1);

    const resultEnvelope = buildFaceResultEnvelope({
      jobEnvelope: context.envelope,
      personStatus: 'KNOWN',
      matchedKnownFaceId: knownFaceId,
      similarity: 0.96,
      confidence: 0.96,
    });

    await cloudQueue.cacheFaceResult(jobId, resultEnvelope);
    await cloudQueue.applyResult(resultEnvelope);

    const eventRow = await pool.query<{
      person_status: string;
      matched_known_face_id: string | null;
      ai_label: string;
      confidence: string;
      aggregate_version: string;
    }>(
      `SELECT person_status, matched_known_face_id, ai_label, confidence, aggregate_version
       FROM events WHERE id = $1`,
      [event.id],
    );
    expect(eventRow.rows[0]).toMatchObject({
      person_status: 'KNOWN',
      matched_known_face_id: knownFaceId,
      ai_label: 'KNOWN',
      aggregate_version: '1',
    });
    expect(Number(eventRow.rows[0]?.confidence)).toBeCloseTo(0.96, 3);

    const receiptRow = await pool.query<{ disposition: string }>(
      `SELECT disposition FROM cloud_result_receipts WHERE job_id = $1`,
      [jobId],
    );
    expect(receiptRow.rows[0]?.disposition).toBe('ACCEPTED');

    const trackRecord = stateService.get(seed.cameraSlug, 'track-fr-01');
    expect(trackRecord?.state).toBe('KNOWN');
    expect(trackRecord?.matchedKnownFaceId).toBe(knownFaceId);

    const cacheHit = sessionCache.matchByEmbedding(
      { ownerScopeId: seed.ownerId, cameraSlug: seed.cameraSlug, collectionVersion: 1 },
      decodeEmbeddingBase64(embeddingB64, 8),
    );
    expect(cacheHit?.entry.knownFaceId).toBe(knownFaceId);
  });

  it('FR-INT-02: stale collectionVersion rejects faceContext() with NotFoundException and records applyResult() as STALE without mutating event', async () => {
    await pool.query("UPDATE cloud_transport_mode SET mode = 'sqs'");
    const knownFaceId = await knownFacesRepository.createRekognition(
      seed.ownerId,
      { personName: 'Tran Thi B' },
      {
        collectionId: `argusai-staging-owner-${seed.ownerId}`,
        faceIds: ['rek-face-002'],
        modelVersion: 'rekognition-7.0',
        sourceImageCount: 1,
      },
    );

    const event = await createPersonEvent('track-fr-02');
    jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => makeAssessResponse(0.91, makeUnitEmbeddingBase64(8, 1)),
    } as Response);

    const { coordinator, cloudQueue, stateService } = buildHarness();
    if (!cloudQueue) throw new Error('Expected CloudQueueService');

    await coordinator.handleTrackEvent({
      messageType: 'new',
      event,
      after: makeFrigateAfter('track-fr-02'),
      isCreated: true,
      camera: seed.camera,
    });

    const jobRow = await pool.query<{ id: string }>(
      `SELECT id FROM cloud_jobs WHERE event_id = $1`,
      [event.id],
    );
    const jobId = jobRow.rows[0]!.id;
    const contextBeforeBump = await cloudQueue.faceContext(jobId);

    const resultEnvelope = buildFaceResultEnvelope({
      jobEnvelope: contextBeforeBump.envelope,
      personStatus: 'KNOWN',
      matchedKnownFaceId: knownFaceId,
      similarity: 0.95,
      confidence: 0.95,
    });
    await cloudQueue.cacheFaceResult(jobId, resultEnvelope);

    // Bump collection version from 1 -> 2 before result arrives
    await knownFacesRepository.update(seed.ownerId, knownFaceId, {
      personName: 'Tran Thi B Updated',
    });

    await expect(cloudQueue.faceContext(jobId)).rejects.toThrow('Face job missing or stale');

    await cloudQueue.applyResult(resultEnvelope);

    const receiptRow = await pool.query<{ disposition: string }>(
      `SELECT disposition FROM cloud_result_receipts WHERE job_id = $1`,
      [jobId],
    );
    expect(receiptRow.rows[0]?.disposition).toBe('STALE');

    const eventRow = await pool.query<{
      person_status: string | null;
      matched_known_face_id: string | null;
      aggregate_version: string;
    }>(`SELECT person_status, matched_known_face_id, aggregate_version FROM events WHERE id = $1`, [
      event.id,
    ]);
    expect(eventRow.rows[0]).toEqual({
      person_status: null,
      matched_known_face_id: null,
      aggregate_version: '0',
    });
    expect(stateService.get(seed.cameraSlug, 'track-fr-02')?.state).toBe('UNDETERMINED');
  });

  it('FR-INT-03: household_ai_module_settings.m1_face_enabled=false marks SQS applyResult as STALE and skips BullMQ FaceRecognitionWorker', async () => {
    await pool.query("UPDATE cloud_transport_mode SET mode = 'sqs'");
    const knownFaceId = await knownFacesRepository.createRekognition(
      seed.ownerId,
      { personName: 'Le Van C' },
      {
        collectionId: `argusai-staging-owner-${seed.ownerId}`,
        faceIds: ['rek-face-003'],
        modelVersion: 'rekognition-7.0',
        sourceImageCount: 1,
      },
    );

    const event = await createPersonEvent('track-fr-03');
    jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => makeAssessResponse(0.92, makeUnitEmbeddingBase64(8, 3)),
    } as Response);

    const { coordinator, cloudQueue, media } = buildHarness();
    if (!cloudQueue) throw new Error('Expected CloudQueueService');

    await coordinator.handleTrackEvent({
      messageType: 'new',
      event,
      after: makeFrigateAfter('track-fr-03'),
      isCreated: true,
      camera: seed.camera,
    });

    const jobId = (
      await pool.query<{ id: string }>(`SELECT id FROM cloud_jobs WHERE event_id = $1`, [event.id])
    ).rows[0]!.id;
    const context = await cloudQueue.faceContext(jobId);
    const resultEnvelope = buildFaceResultEnvelope({
      jobEnvelope: context.envelope,
      personStatus: 'KNOWN',
      matchedKnownFaceId: knownFaceId,
      similarity: 0.94,
      confidence: 0.94,
    });
    await cloudQueue.cacheFaceResult(jobId, resultEnvelope);

    // Disable M1 Face at household level before result is applied
    await pool.query(
      `INSERT INTO household_ai_module_settings (owner_user_id, m1_face_enabled, updated_by_user_id)
       VALUES ($1, FALSE, $1)`,
      [seed.ownerId],
    );

    await cloudQueue.applyResult(resultEnvelope);

    const receipt = await pool.query<{ disposition: string }>(
      `SELECT disposition FROM cloud_result_receipts WHERE job_id = $1`,
      [jobId],
    );
    expect(receipt.rows[0]?.disposition).toBe('STALE');

    const eventRow = await pool.query<{ person_status: string | null; aggregate_version: string }>(
      `SELECT person_status, aggregate_version FROM events WHERE id = $1`,
      [event.id],
    );
    expect(eventRow.rows[0]).toEqual({ person_status: null, aggregate_version: '0' });

    // Also verify BullMQ FaceRecognitionWorker skips processing when m1_face_enabled = false
    const worker = new FaceRecognitionWorker(
      media,
      new ConfigService({ FACE_JOB_TRANSPORT: 'bullmq' }),
      aiResultsService,
      coordinator,
      db,
    );
    await worker.process({
      data: {
        eventId: event.id,
        trackId: 'track-fr-03-bull',
        cameraSlug: seed.cameraSlug,
        ownerScopeId: seed.ownerId,
        collectionVersion: 1,
      },
    } as Job<MatchFaceJob, void, string>);

    expect(media.getCroppedSnapshot).not.toHaveBeenCalled();
  });

  it('FR-INT-04: LOCAL mode resolves face_collection_sync.synced_version and hits Layer 3 FaceSessionCacheService on second track', async () => {
    const knownFaceId = await knownFacesRepository.create(
      seed.ownerId,
      { personName: 'Pham Thi D' },
      makeLocalEmbeddingBuffer(8, 4),
      8,
      'sface-2021',
      1,
    );
    // Simulate version=4 in DB while AI service is synced up to version=3
    await pool.query(
      `UPDATE face_collection_sync SET version = 4, synced_version = 3, last_synced_at = now()
       WHERE owner_user_id = $1`,
      [seed.ownerId],
    );

    const event1 = await createPersonEvent('track-fr-04-a');
    const event2 = await createPersonEvent('track-fr-04-b');
    const embeddingB64 = makeUnitEmbeddingBase64(8, 4);

    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/face/assess')) {
        return {
          ok: true,
          json: async () => makeAssessResponse(0.93, embeddingB64),
        } as Response;
      }
      if (url.endsWith('/face/match')) {
        return {
          ok: true,
          json: async () => ({
            requestId: randomUUID(),
            collectionVersion: 3,
            personStatus: 'KNOWN',
            matchedKnownFaceId: knownFaceId,
            matchedPersonName: 'Pham Thi D',
            similarity: 0.94,
            labelConfidence: 0.94,
            thresholdUsed: 0.6,
            confidencePolicyVersion: 'v1',
            qualityReason: null,
            modelVersion: 'sface-2021',
            processedAt: new Date().toISOString(),
            error: null,
          }),
        } as Response;
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    });

    const { coordinator, faceQueue, media, config } = buildHarness({
      FACE_JOB_TRANSPORT: 'bullmq',
      FACE_PROVIDER: 'local',
    });

    await coordinator.handleTrackEvent({
      messageType: 'new',
      event: event1,
      after: makeFrigateAfter('track-fr-04-a', 1700000200),
      isCreated: true,
      camera: seed.camera,
    });

    expect(faceQueue.add).toHaveBeenCalledTimes(1);
    const dispatchedJob = (faceQueue.add as jest.Mock).mock.calls[0]![1] as MatchFaceJob;
    expect(dispatchedJob.collectionVersion).toBe(3);

    const worker = new FaceRecognitionWorker(media, config, aiResultsService, coordinator, db);
    await worker.process({ data: dispatchedJob } as Job<MatchFaceJob, void, string>);

    // End track 1 so anti-tailgating guard allows returning person on track 2 to reuse Layer 3 SessionCache
    await coordinator.handleTrackEvent({
      messageType: 'end',
      event: event1,
      after: makeFrigateAfter('track-fr-04-a', 1700000200),
      isCreated: false,
      camera: seed.camera,
    });

    // Second track arrives with matching embedding -> should hit Layer 3 SessionCache and skip BullMQ dispatch
    await coordinator.handleTrackEvent({
      messageType: 'new',
      event: event2,
      after: makeFrigateAfter('track-fr-04-b', 1700000210),
      isCreated: true,
      camera: seed.camera,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(3); // assess(track1), match(track1), assess(track2)
    expect(faceQueue.add).toHaveBeenCalledTimes(1); // still 1 — track 2 resolved from SessionCache

    const eventsCheck = await pool.query<{
      id: string;
      person_status: string;
      matched_known_face_id: string;
      ai_model_version: string;
    }>(
      `SELECT id, person_status, matched_known_face_id, ai_model_version
       FROM events WHERE id = ANY($1) ORDER BY detected_at ASC`,
      [[event1.id, event2.id]],
    );
    expect(eventsCheck.rows).toHaveLength(2);
    expect(eventsCheck.rows[0]).toMatchObject({
      id: event1.id,
      person_status: 'KNOWN',
      matched_known_face_id: knownFaceId,
      ai_model_version: 'sface-2021',
    });
    expect(eventsCheck.rows[1]).toMatchObject({
      id: event2.id,
      person_status: 'KNOWN',
      matched_known_face_id: knownFaceId,
      ai_model_version: 'local-session-cache-v1',
    });
  });

  it('FR-INT-05: bounded revision 2 retry after UNDETERMINED persists second cloud_jobs row and updates event to KNOWN', async () => {
    await pool.query("UPDATE cloud_transport_mode SET mode = 'sqs'");
    const knownFaceId = await knownFacesRepository.createRekognition(
      seed.ownerId,
      { personName: 'Hoang Van E' },
      {
        collectionId: `argusai-staging-owner-${seed.ownerId}`,
        faceIds: ['rek-face-005'],
        modelVersion: 'rekognition-7.0',
        sourceImageCount: 1,
      },
    );

    const event = await createPersonEvent('track-fr-05');
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        json: async () => makeAssessResponse(0.86, makeUnitEmbeddingBase64(8, 5)),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => makeAssessResponse(0.95, makeUnitEmbeddingBase64(8, 6)),
      } as Response);

    const { coordinator, cloudQueue, stateService } = buildHarness();
    if (!cloudQueue) throw new Error('Expected CloudQueueService');

    await coordinator.handleTrackEvent({
      messageType: 'new',
      event,
      after: makeFrigateAfter('track-fr-05', 1700000300),
      isCreated: true,
      camera: seed.camera,
    });

    const rev1JobRow = (
      await pool.query<{ id: string }>(
        `SELECT id FROM cloud_jobs WHERE event_id = $1 AND revision = 1`,
        [event.id],
      )
    ).rows[0]!;
    const rev1Context = await cloudQueue.faceContext(rev1JobRow.id);
    const rev1Envelope = buildFaceResultEnvelope({
      jobEnvelope: rev1Context.envelope,
      personStatus: 'UNDETERMINED',
      matchedKnownFaceId: null,
      similarity: null,
      confidence: null,
      qualityReason: 'NO_FACE_DETECTED',
    });
    await cloudQueue.cacheFaceResult(rev1JobRow.id, rev1Envelope);
    await cloudQueue.applyResult(rev1Envelope);

    expect(stateService.get(seed.cameraSlug, 'track-fr-05')?.state).toBe('UNDETERMINED');

    // Second update with higher qualityScore (0.95 > 0.86) triggers bounded revision=2 retry
    await coordinator.handleTrackEvent({
      messageType: 'update',
      event,
      after: { ...makeFrigateAfter('track-fr-05', 1700000300), frame_time: 1700000302 },
      isCreated: false,
      camera: seed.camera,
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);

    const allJobs = await pool.query<{ id: string; revision: number; status: string }>(
      `SELECT id, revision, status FROM cloud_jobs WHERE event_id = $1 ORDER BY revision ASC`,
      [event.id],
    );
    expect(allJobs.rows).toHaveLength(2);
    expect(allJobs.rows[0]?.revision).toBe(1);
    expect(allJobs.rows[1]?.revision).toBe(2);

    const rev2JobId = allJobs.rows[1]!.id;
    const rev2Context = await cloudQueue.faceContext(rev2JobId);
    const rev2Envelope = buildFaceResultEnvelope({
      jobEnvelope: rev2Context.envelope,
      personStatus: 'KNOWN',
      matchedKnownFaceId: knownFaceId,
      similarity: 0.97,
      confidence: 0.97,
    });
    await cloudQueue.cacheFaceResult(rev2JobId, rev2Envelope);
    await cloudQueue.applyResult(rev2Envelope);

    const finalEvent = await pool.query<{
      person_status: string;
      matched_known_face_id: string;
      aggregate_version: string;
    }>(`SELECT person_status, matched_known_face_id, aggregate_version FROM events WHERE id = $1`, [
      event.id,
    ]);
    expect(finalEvent.rows[0]).toMatchObject({
      person_status: 'KNOWN',
      matched_known_face_id: knownFaceId,
      aggregate_version: '2',
    });
    expect(stateService.get(seed.cameraSlug, 'track-fr-05')?.state).toBe('KNOWN');
    expect(stateService.getMetrics().retriesDispatched).toBe(1);
  });
});
