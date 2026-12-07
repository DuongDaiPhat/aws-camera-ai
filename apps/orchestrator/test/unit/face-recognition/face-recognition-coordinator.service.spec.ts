import { ConfigService } from '@nestjs/config';
import type { Queue } from 'bullmq';
import sharp from 'sharp';
import type { AiResultsService } from '../../../src/ai-results/ai-results.service';
import type { CloudQueueService } from '../../../src/cloud-queue/cloud-queue.service';
import type { DatabaseService } from '../../../src/database/database.service';
import type {
  CameraRecord,
  EventRecord,
  EventsRepository,
} from '../../../src/events/events.repository';
import {
  FaceQualityGateClient,
  type FaceQualityGateResult,
} from '../../../src/face-recognition/face-quality-gate.client';
import { FaceRecognitionCoordinatorService } from '../../../src/face-recognition/face-recognition-coordinator.service';
import {
  computeAppearanceSignature,
  FaceSessionCacheService,
} from '../../../src/face-recognition/face-session-cache.service';
import { TrackIdentityStateService } from '../../../src/face-recognition/track-identity-state.service';
import type { FrigateMediaAdapter } from '../../../src/media/frigate-media.adapter';
import type { FrigateDetectionTrackerService } from '../../../src/frigate/frigate-detection-tracker.service';

function encodeVector(values: number[]): string {
  const buf = Buffer.alloc(values.length * 4);
  for (let i = 0; i < values.length; i++) {
    buf.writeFloatLE(values[i]!, i * 4);
  }
  return buf.toString('base64');
}

async function solidJpeg(
  top: { r: number; g: number; b: number },
  bottom: { r: number; g: number; b: number },
): Promise<Buffer> {
  const width = 24;
  const height = 24;
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    const c = y < height / 2 ? top : bottom;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 3;
      raw[idx] = c.r;
      raw[idx + 1] = c.g;
      raw[idx + 2] = c.b;
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 95 })
    .toBuffer();
}

function makeCamera(overrides: Partial<CameraRecord> = {}): CameraRecord {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Front Door',
    slug: 'cam_front',
    owner_user_id: '33333333-3333-4333-8333-333333333333',
    ...overrides,
  };
}

function makeEvent(overrides: Partial<EventRecord> = {}): EventRecord {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    camera_id: '22222222-2222-4222-8222-222222222222',
    zone_id: null,
    event_type: 'PERSON_DETECTED',
    status: 'DETECTED',
    priority: 'P3',
    source: 'FRIGATE',
    track_id: 'track-1',
    dedup_key: 'frigate:cam_front:track-1',
    confidence: null,
    detection_confidence: 0.9,
    ai_results: [],
    correlation_id: '44444444-4444-4444-8444-444444444444',
    detected_at: new Date('2026-11-22T00:00:00.000Z'),
    created_at: new Date('2026-11-22T00:00:00.000Z'),
    updated_at: new Date('2026-11-22T00:00:00.000Z'),
    ...overrides,
  };
}

function makeGateResult(overrides: Partial<FaceQualityGateResult> = {}): FaceQualityGateResult {
  return {
    passed: true,
    qualityScore: 0.9,
    faceCount: 1,
    rejectionReason: null,
    metrics: null,
    boundingBox: { x: 0.1, y: 0.1, width: 0.3, height: 0.4 },
    embeddingBase64: encodeVector([1, 0, 0, 0]),
    embeddingDim: 4,
    modelVersion: 'yunet-2023mar-sface-2021dec',
    gateStatus: 'READY',
    failOpenApplied: false,
    ...overrides,
  };
}

describe('FaceRecognitionCoordinatorService (Layers 1-4 E2E Orchestration)', () => {
  const aliceId = '55555555-5555-4555-8555-555555555555';

  function buildHarness(
    envOverrides: Record<string, string> = {},
    detectionTracker?: FrigateDetectionTrackerService,
  ) {
    const config = new ConfigService({
      FACE_JOB_TRANSPORT: 'sqs',
      FACE_TRACK_OPTIMIZATION_ENABLED: 'true',
      FACE_MIN_SAMPLE_INTERVAL_MS: '350',
      FACE_BEST_SHOT_WINDOW_MS: '1200',
      FACE_BEST_SHOT_MAX_SAMPLES: '4',
      FACE_BEST_SHOT_EARLY_DISPATCH_SCORE: '0.82',
      FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'true',
      FACE_REQUIRE_TIMESTAMPED_FRAME: 'false',
      FACE_UNDETERMINED_MAX_RETRIES: '2',
      FACE_UNDETERMINED_RETRY_COOLDOWN_MS: '4000',
      FACE_UNKNOWN_ALLOW_SINGLE_RECHECK: 'true',
      FACE_UNKNOWN_RECHECK_MIN_QUALITY_GAIN: '0.15',
      ...envOverrides,
    });
    const stateService = new TrackIdentityStateService(config);
    const sessionCache = new FaceSessionCacheService(config);
    const assess = jest.fn<Promise<FaceQualityGateResult>, [Buffer]>();
    const qualityGateClient = { assess } as unknown as FaceQualityGateClient;
    const getCroppedSnapshot = jest.fn<Promise<Buffer | null>, [string]>();
    const getTimestampedPersonCrop = jest.fn().mockResolvedValue(null);
    const getTimestampedFrameTime = jest.fn().mockReturnValue(null);
    const frigateMedia = {
      getCroppedSnapshot,
      getCurrentPersonCrop: getCroppedSnapshot,
      getTimestampedPersonCrop,
      getTimestampedFrameTime,
    } as unknown as FrigateMediaAdapter;
    const submitAiResult = jest.fn().mockResolvedValue({
      resultId: '66666666-6666-4666-8666-666666666666',
      disposition: 'ACCEPTED',
      aggregateVersion: 2,
    });
    const aiResultsService = { submit: submitAiResult } as unknown as AiResultsService;
    const enqueueFaceJob = jest.fn().mockResolvedValue({
      created: true,
      jobId: '77777777-7777-4777-8777-777777777777',
      status: 'PENDING',
    });
    const registerRecognitionResultListener = jest.fn();
    const cloudQueue = {
      enqueueFaceJob,
      registerRecognitionResultListener,
    } as unknown as CloudQueueService;
    const faceQueueAdd = jest.fn().mockResolvedValue({});
    const faceQueue = { add: faceQueueAdd } as unknown as Queue;
    const eventsRepository = {
      getSyncedFaceCollectionVersion: jest.fn().mockResolvedValue(1),
    } as unknown as EventsRepository;
    let currentCollectionVersion = 1;
    const dbQuery = jest.fn(async (sql: string) => {
      if (sql.includes('cloud_face_collections')) {
        return { rows: [{ version: currentCollectionVersion }] };
      }
      if (sql.includes('known_faces')) {
        return { rows: [{ person_name: 'Alice' }] };
      }
      return { rows: [] };
    });
    const databaseService = { query: dbQuery } as unknown as DatabaseService;

    const coordinator = new FaceRecognitionCoordinatorService(
      config,
      stateService,
      sessionCache,
      qualityGateClient,
      frigateMedia,
      aiResultsService,
      eventsRepository,
      databaseService,
      cloudQueue,
      faceQueue,
      detectionTracker,
    );

    return {
      coordinator,
      stateService,
      sessionCache,
      assess,
      getCroppedSnapshot,
      getTimestampedPersonCrop,
      getTimestampedFrameTime,
      submitAiResult,
      enqueueFaceJob,
      faceQueueAdd,
      setCollectionVersion: (v: number) => {
        currentCollectionVersion = v;
      },
    };
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('reuses a canonical incident only after ended-track Re-ID, and rejects a different clear face', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(4000);
    const tracker = {
      getCanonicalTrackId: () => 'track-old',
    } as unknown as FrigateDetectionTrackerService;
    const h = buildHarness({}, tracker);
    const camera = makeCamera();
    const box = [100, 100, 220, 340];
    const crop = await solidJpeg({ r: 20, g: 40, b: 220 }, { r: 30, g: 30, b: 30 });
    const { record } = h.stateService.getOrCreate(
      {
        cameraSlug: 'cam_front',
        trackId: 'track-old',
        eventId: makeEvent().id,
        cameraId: camera.id,
        ownerScopeId: camera.owner_user_id!,
        collectionVersion: 1,
        sourceSessionId: 'old-source',
      },
      1000,
    );
    h.stateService.markKnownFromLocalCache(record, aliceId, 'Alice', 1, box, 1000);
    record.endedAt = 2000;
    h.sessionCache.upsertKnown(
      { ownerScopeId: camera.owner_user_id!, cameraSlug: 'cam_front', collectionVersion: 1 },
      {
        knownFaceId: aliceId,
        personName: 'Alice',
        trackId: 'track-old',
        embedding: new Float32Array([1, 0, 0, 0]),
        appearanceSignature: await computeAppearanceSignature(crop),
        lastBox: box,
        endedAt: 2000,
      },
      1000,
    );
    h.getTimestampedPersonCrop.mockResolvedValue(crop);
    const after = {
      id: 'track-new',
      camera: 'cam_front',
      frame_time: 4,
      label: 'person',
      score: 0.9,
      box,
    };
    h.assess.mockResolvedValue(makeGateResult());
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBe(
      'frigate:cam_front:track-old',
    );
    h.getTimestampedPersonCrop.mockResolvedValueOnce(null);
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera, 250)).resolves.toBe(
      'frigate:cam_front:track-old',
    );
    jest
      .spyOn(tracker, 'getCanonicalTrackId')
      .mockReturnValueOnce('track-new')
      .mockReturnValueOnce('track-new')
      .mockReturnValue('track-old');
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera, 250)).resolves.toBe(
      'frigate:cam_front:track-old',
    );
    h.assess.mockResolvedValue(makeGateResult({ embeddingBase64: encodeVector([0, 1, 0, 0]) }));
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();
    h.assess.mockResolvedValue(
      makeGateResult({ passed: false, faceCount: 2, rejectionReason: 'MULTIPLE_FACES' }),
    );
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();
    h.assess.mockResolvedValue(
      makeGateResult({ passed: false, faceCount: 0, rejectionReason: 'NO_FACE_DETECTED' }),
    );
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBe(
      'frigate:cam_front:track-old',
    );
    h.assess.mockResolvedValue(
      makeGateResult({ passed: false, faceCount: 1, rejectionReason: 'FACE_TOO_SMALL' }),
    );
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBe(
      'frigate:cam_front:track-old',
    );
    h.assess.mockResolvedValue(
      makeGateResult({ gateStatus: 'UNAVAILABLE', failOpenApplied: true }),
    );
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();
    record.endedAt = null;
    h.assess.mockResolvedValue(makeGateResult());
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();
    h.coordinator.onModuleDestroy();
  });

  it('observes the full window despite a 0.99 first sample or a full sample budget', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(10_000);
      const h = buildHarness({
        FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false',
        FACE_BEST_SHOT_WINDOW_MS: '4000',
        FACE_BEST_SHOT_MAX_SAMPLES: '2',
      });
      const input = {
        messageType: 'new' as const,
        event: makeEvent(),
        after: { id: 'track-1', camera: 'cam_front', frame_time: 10, label: 'person', score: 0.9 },
        isCreated: true,
        camera: makeCamera(),
      };
      h.getCroppedSnapshot.mockResolvedValue(Buffer.from('first'));
      h.assess.mockResolvedValue(makeGateResult({ qualityScore: 0.99 }));
      await h.coordinator.handleTrackEvent(input);
      expect(h.enqueueFaceJob).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(400);
      h.getCroppedSnapshot.mockResolvedValue(Buffer.from('best'));
      h.assess.mockResolvedValue(makeGateResult({ qualityScore: 1 }));
      await h.coordinator.handleTrackEvent({ ...input, messageType: 'update', isCreated: false });
      expect(h.enqueueFaceJob).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(3599);
      expect(h.enqueueFaceJob).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(h.enqueueFaceJob).toHaveBeenCalledWith(
        expect.objectContaining({ imageBuffer: Buffer.from('best') }),
      );
      expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);
      h.coordinator.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('requires paired pixels even for one person in strict mode', async () => {
    const h = buildHarness({ FACE_REQUIRE_TIMESTAMPED_FRAME: 'true' });
    h.getCroppedSnapshot.mockResolvedValue(Buffer.from('unpaired'));
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent(),
      after: {
        id: 'track-1',
        camera: 'cam_front',
        frame_time: Date.now() / 1000,
        label: 'person',
        score: 0.9,
      },
      isCreated: true,
      camera: makeCamera(),
    });
    expect(h.getCroppedSnapshot).not.toHaveBeenCalled();
    expect(h.assess).not.toHaveBeenCalled();
    h.coordinator.onModuleDestroy();
  });

  it('includes a better assessment in flight when the track ends', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(10_000);
      const h = buildHarness({ FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false' });
      const input = {
        messageType: 'new' as const,
        event: makeEvent(),
        after: { id: 'track-1', camera: 'cam_front', frame_time: 10, label: 'person', score: 0.9 },
        isCreated: true,
        camera: makeCamera(),
      };
      h.getCroppedSnapshot.mockResolvedValue(Buffer.from('first'));
      h.assess.mockResolvedValue(makeGateResult({ qualityScore: 0.6 }));
      await h.coordinator.handleTrackEvent(input);
      await jest.advanceTimersByTimeAsync(400);
      let complete!: (value: FaceQualityGateResult) => void;
      let entered!: () => void;
      const assessmentStarted = new Promise<void>((resolve) => {
        entered = resolve;
      });
      h.getCroppedSnapshot.mockResolvedValue(Buffer.from('best'));
      h.assess.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            complete = resolve;
            entered();
          }),
      );
      const sampling = h.coordinator.handleTrackEvent({
        ...input,
        messageType: 'update',
        isCreated: false,
      });
      await assessmentStarted;
      await h.coordinator.handleTrackEvent({ ...input, messageType: 'end', isCreated: false });
      expect(h.enqueueFaceJob).not.toHaveBeenCalled();
      complete(makeGateResult({ qualityScore: 0.8 }));
      await sampling;
      expect(h.enqueueFaceJob).toHaveBeenCalledWith(
        expect.objectContaining({ imageBuffer: Buffer.from('best') }),
      );
      expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);
      h.coordinator.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('collects timestamped frame updates without another Frigate event', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(10_000);
      const h = buildHarness({
        FACE_REQUIRE_TIMESTAMPED_FRAME: 'true',
        FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false',
      });
      h.getTimestampedFrameTime.mockReturnValue(10_000);
      h.getTimestampedPersonCrop.mockResolvedValue(Buffer.from('first'));
      h.assess.mockResolvedValue(makeGateResult({ qualityScore: 0.6 }));
      await h.coordinator.handleTrackEvent({
        messageType: 'new',
        event: makeEvent(),
        after: { id: 'track-1', camera: 'cam_front', frame_time: 10, label: 'person', score: 0.9 },
        isCreated: true,
        camera: makeCamera(),
      });
      await jest.advanceTimersByTimeAsync(400);
      h.getTimestampedFrameTime.mockReturnValue(10_400);
      h.getTimestampedPersonCrop.mockResolvedValue(Buffer.from('better-frame'));
      h.assess.mockResolvedValue(makeGateResult({ qualityScore: 0.8 }));
      await h.coordinator.sampleAvailableFrame('cam_front', ['track-1']);
      expect(h.getTimestampedPersonCrop).toHaveBeenLastCalledWith(
        'cam_front',
        'track-1',
        10_400,
        10_000,
      );
      expect(h.getCroppedSnapshot).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(800);
      expect(h.enqueueFaceJob).toHaveBeenCalledWith(
        expect.objectContaining({ imageBuffer: Buffer.from('better-frame') }),
      );
      h.coordinator.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('requires the matching timestamped track crop when several people are present', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(30_000);
    const tracker = {
      frames: {
        get: () => [
          {
            frameTime: 29950,
            objects: [
              { id: 'track-1', box: [0, 0, 100, 200], observedAt: 29950 },
              { id: 'track-2', box: [30, 0, 130, 200], observedAt: 29950 },
            ],
          },
        ],
      },
      getCanonicalTrackId: () => undefined,
    } as unknown as FrigateDetectionTrackerService;
    const h = buildHarness({}, tracker);
    h.getCroppedSnapshot.mockResolvedValue(Buffer.from('wrong-latest-person'));
    h.assess.mockResolvedValue(makeGateResult());
    const input = {
      messageType: 'new' as const,
      event: makeEvent(),
      after: {
        id: 'track-1',
        camera: 'cam_front',
        frame_time: 29.95,
        label: 'person',
        score: 0.9,
        box: [0, 0, 100, 200],
      },
      isCreated: true,
      camera: makeCamera(),
    };
    await h.coordinator.handleTrackEvent(input);
    expect(h.getCroppedSnapshot).not.toHaveBeenCalled();
    expect(h.assess).not.toHaveBeenCalled();
    expect(h.enqueueFaceJob).not.toHaveBeenCalled();
    h.getTimestampedPersonCrop.mockResolvedValue(Buffer.from('paired-track-1'));
    jest.spyOn(Date, 'now').mockReturnValue(30_400);
    await h.coordinator.handleTrackEvent(input);
    expect(h.assess).toHaveBeenCalledWith(Buffer.from('paired-track-1'));
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);
    h.coordinator.onModuleDestroy();
  });

  it('uses fresh frame telemetry when a person event was delayed by media synchronization', async () => {
    jest.spyOn(Date, 'now').mockReturnValue(30_000);
    const latestBox = [220, 100, 420, 600];
    const tracker = {
      frames: {
        get: () => [
          { frameTime: 29_950, objects: [{ id: 'track-1', box: latestBox, observedAt: 29_950 }] },
        ],
      },
      getCanonicalTrackId: () => undefined,
    } as unknown as FrigateDetectionTrackerService;
    const h = buildHarness({}, tracker);
    h.getCroppedSnapshot.mockResolvedValue(Buffer.from('current-person'));
    h.assess.mockResolvedValue(makeGateResult());
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent(),
      after: {
        id: 'track-1',
        camera: 'cam_front',
        frame_time: 20,
        label: 'person',
        score: 0.9,
        box: [10, 10, 20, 40],
      },
      isCreated: true,
      camera: makeCamera(),
    });
    expect(h.getCroppedSnapshot).toHaveBeenCalledWith('cam_front', latestBox, 1280, 720, 29.95);
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);
    h.coordinator.onModuleDestroy();
  });

  it('produces 0 AWS calls when person shows back of head / no face through entire track', async () => {
    const h = buildHarness();
    let now = 10_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    h.getCroppedSnapshot.mockResolvedValue(Buffer.from('back-of-head'));
    h.assess.mockResolvedValue(
      makeGateResult({
        passed: false,
        qualityScore: 0,
        faceCount: 0,
        rejectionReason: 'NO_FACE_DETECTED',
        embeddingBase64: null,
        embeddingDim: null,
        boundingBox: null,
      }),
    );

    const camera = makeCamera();
    const event = makeEvent();
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event,
      after: { id: 'track-1', camera: 'cam_front', frame_time: 10, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    now += 400;
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event,
      after: { id: 'track-1', camera: 'cam_front', frame_time: 10.4, label: 'person', score: 0.91 },
      isCreated: false,
      camera,
    });
    now += 400;
    await h.coordinator.handleTrackEvent({
      messageType: 'end',
      event,
      after: { id: 'track-1', camera: 'cam_front', frame_time: 10.8, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });

    expect(h.enqueueFaceJob).not.toHaveBeenCalled();
    expect(h.faceQueueAdd).not.toHaveBeenCalled();
    expect(h.stateService.getMetrics().gateRejected).toBe(2);
    h.coordinator.onModuleDestroy();
  });

  it('starts the Best-Shot window at the first accepted face after rejected distant frames', async () => {
    jest.useFakeTimers();
    try {
      const h = buildHarness();
      jest.setSystemTime(10_000);
      h.getCroppedSnapshot.mockResolvedValue(Buffer.from('distant-person'));
      h.assess.mockResolvedValue(
        makeGateResult({ passed: false, rejectionReason: 'FACE_TOO_SMALL' }),
      );
      const input = {
        messageType: 'new' as const,
        event: makeEvent(),
        after: { id: 'track-1', camera: 'cam_front', frame_time: 10, label: 'person', score: 0.9 },
        isCreated: true,
        camera: makeCamera(),
      };
      await h.coordinator.handleTrackEvent(input);
      jest.setSystemTime(15_000);
      h.getCroppedSnapshot.mockResolvedValue(Buffer.from('first-acceptable-face'));
      h.assess.mockResolvedValue(makeGateResult({ qualityScore: 0.65 }));
      await h.coordinator.handleTrackEvent({ ...input, messageType: 'update', isCreated: false });
      expect(h.enqueueFaceJob).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(400);
      h.getCroppedSnapshot.mockResolvedValue(Buffer.from('better-face'));
      h.assess.mockResolvedValue(makeGateResult({ qualityScore: 0.78 }));
      await h.coordinator.handleTrackEvent({ ...input, messageType: 'update', isCreated: false });
      await jest.advanceTimersByTimeAsync(799);
      expect(h.enqueueFaceJob).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);
      expect(h.enqueueFaceJob).toHaveBeenCalledWith(
        expect.objectContaining({ imageBuffer: Buffer.from('better-face') }),
      );
      h.coordinator.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('selects the highest quality Best-Shot within window and freezes KNOWN across updates', async () => {
    const h = buildHarness();
    let now = 20_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const camera = makeCamera();
    const event = makeEvent();

    const crop1 = Buffer.from('crop-score-0.55');
    const crop2 = Buffer.from('crop-score-0.78');
    const crop3 = Buffer.from('crop-score-0.61');
    const crop4 = Buffer.from('crop-score-0.65');

    h.getCroppedSnapshot
      .mockResolvedValueOnce(crop1)
      .mockResolvedValueOnce(crop2)
      .mockResolvedValueOnce(crop3)
      .mockResolvedValueOnce(crop4);
    h.assess
      .mockResolvedValueOnce(makeGateResult({ qualityScore: 0.55 }))
      .mockResolvedValueOnce(makeGateResult({ qualityScore: 0.78 }))
      .mockResolvedValueOnce(makeGateResult({ qualityScore: 0.61 }))
      .mockResolvedValueOnce(makeGateResult({ qualityScore: 0.65 }));

    for (let i = 0; i < 4; i++) {
      await h.coordinator.handleTrackEvent({
        messageType: i === 0 ? 'new' : 'update',
        event,
        after: {
          id: 'track-1',
          camera: 'cam_front',
          frame_time: 20 + i * 0.4,
          label: 'person',
          score: 0.9,
          box: [100, 100, 200, 300],
        },
        isCreated: i === 0,
        camera,
      });
      now += 400;
    }

    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);
    expect(h.enqueueFaceJob).toHaveBeenCalledWith(
      expect.objectContaining({
        eventId: event.id,
        revision: 1,
        imageBuffer: crop2, // Best-Shot (0.78) selected over later 0.61 and 0.65!
      }),
    );

    // While PENDING_RECOGNITION, updates are skipped.
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event,
      after: { id: 'track-1', camera: 'cam_front', frame_time: 22, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.stateService.getMetrics().pendingSkips).toBe(1);
    expect(h.getCroppedSnapshot).toHaveBeenCalledTimes(4);

    // Recognition finishes as KNOWN.
    await h.coordinator.onRecognitionResult({
      eventId: event.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 'track-1',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      matchedKnownFaceId: aliceId,
      similarity: 0.96,
      disposition: 'ACCEPTED',
    });

    // Subsequent updates are frozen forever for this track.
    for (let i = 0; i < 3; i++) {
      now += 1000;
      await h.coordinator.handleTrackEvent({
        messageType: 'update',
        event,
        after: {
          id: 'track-1',
          camera: 'cam_front',
          frame_time: 23 + i,
          label: 'person',
          score: 0.92,
          box: [150 + i * 10, 100, 250 + i * 10, 300],
        },
        isCreated: false,
        camera,
      });
    }
    expect(h.stateService.getMetrics().frozenKnownSkips).toBe(3);
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);
    expect(h.getCroppedSnapshot).toHaveBeenCalledTimes(4);
    h.coordinator.onModuleDestroy();
  });

  it('hits local embedding session cache on track drop with 0 AWS calls, while calling AWS for tailgating stranger', async () => {
    const h = buildHarness();
    let now = 30_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const camera = makeCamera();

    const aliceCrop = await solidJpeg({ r: 10, g: 40, b: 220 }, { r: 25, g: 25, b: 30 });
    const strangerCrop = await solidJpeg({ r: 220, g: 30, b: 20 }, { r: 240, g: 240, b: 240 });
    const aliceEmb = encodeVector([1, 0, 0, 0]);
    const aliceEmbDropped = encodeVector([0.96, 0.2, 0, 0]);
    const strangerEmb = encodeVector([0, 1, 0, 0]);

    // Track 1: Alice identified by AWS.
    const event1 = makeEvent({ id: '11111111-1111-4111-8111-111111111111', track_id: 'track-1' });
    h.getCroppedSnapshot.mockResolvedValueOnce(aliceCrop);
    h.assess.mockResolvedValueOnce(
      makeGateResult({ qualityScore: 0.9, embeddingBase64: aliceEmb }),
    );

    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event1,
      after: {
        id: 'track-1',
        camera: 'cam_front',
        frame_time: 30,
        label: 'person',
        score: 0.92,
        box: [100, 100, 220, 340],
      },
      isCreated: true,
      camera,
    });
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);

    await h.coordinator.onRecognitionResult({
      eventId: event1.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 'track-1',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      matchedKnownFaceId: aliceId,
      matchedPersonName: 'Alice',
      similarity: 0.95,
      disposition: 'ACCEPTED',
    });

    // End Track 1 at t=31s
    now += 1_000;
    await h.coordinator.handleTrackEvent({
      messageType: 'end',
      event: event1,
      after: {
        id: 'track-1',
        camera: 'cam_front',
        frame_time: 31,
        label: 'person',
        score: 0.9,
        box: [105, 100, 225, 340],
      },
      isCreated: false,
      camera,
    });

    // Track 2: Frigate dropped Alice's track and created track-2 at far box -> embedding cache hits!
    now += 1_000;
    const event2 = makeEvent({ id: '11111111-1111-4111-8111-111111111112', track_id: 'track-2' });
    h.getCroppedSnapshot.mockResolvedValueOnce(aliceCrop);
    h.assess.mockResolvedValueOnce(
      makeGateResult({ qualityScore: 0.88, embeddingBase64: aliceEmbDropped }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event2,
      after: {
        id: 'track-2',
        camera: 'cam_front',
        frame_time: 32,
        label: 'person',
        score: 0.91,
        box: [600, 100, 720, 340],
      },
      isCreated: true,
      camera,
    });

    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1); // Still 1: 0 extra AWS calls!
    expect(h.stateService.getMetrics().sessionCacheHits).toBe(1);
    expect(h.submitAiResult).toHaveBeenCalledWith(
      event2.id,
      expect.objectContaining({
        eventId: event2.id,
        observationId: 'track:track-2:face',
        personStatus: 'KNOWN',
        matchedKnownFaceId: aliceId,
        revision: 1,
        results: [
          expect.objectContaining({
            metadata: expect.objectContaining({
              provider: 'local-session-cache',
              cacheHit: true,
            }),
          }),
        ],
      }),
    );

    // Track 3: Tailgating stranger right next to Track 1/2 with different appearance & face -> MUST call AWS!
    now += 1_000;
    const event3 = makeEvent({
      id: '11111111-1111-4111-8111-111111111113',
      track_id: 'track-stranger',
    });
    h.getCroppedSnapshot.mockResolvedValueOnce(strangerCrop);
    h.assess.mockResolvedValueOnce(
      makeGateResult({ qualityScore: 0.89, embeddingBase64: strangerEmb }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event3,
      after: {
        id: 'track-stranger',
        camera: 'cam_front',
        frame_time: 33,
        label: 'person',
        score: 0.9,
        box: [108, 102, 228, 342],
      },
      isCreated: true,
      camera,
    });

    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(2);
    expect(h.enqueueFaceJob).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventId: event3.id,
        trackId: 'track-stranger',
        revision: 1,
      }),
    );
    h.coordinator.onModuleDestroy();
  });

  it.each(['different-face', 'multiple-faces'])(
    'does not borrow a recently ended identity for %s despite matching clothes',
    async (scenario) => {
      const h = buildHarness();
      jest.spyOn(Date, 'now').mockReturnValue(30_000);
      const camera = makeCamera();
      const crop = await solidJpeg({ r: 20, g: 20, b: 20 }, { r: 30, g: 30, b: 30 });
      h.sessionCache.upsertKnown(
        { ownerScopeId: camera.owner_user_id!, cameraSlug: camera.slug, collectionVersion: 1 },
        {
          knownFaceId: aliceId,
          personName: 'Alice',
          trackId: 'ended-alice',
          embedding: new Float32Array([1, 0, 0, 0]),
          appearanceSignature: await computeAppearanceSignature(crop),
          lastBox: [100, 100, 220, 340],
          confirmedAt: 28_000,
          endedAt: 29_000,
        },
        29_000,
      );
      h.getCroppedSnapshot.mockResolvedValue(crop);
      h.assess.mockResolvedValue(
        makeGateResult(
          scenario === 'different-face'
            ? { embeddingBase64: encodeVector([0, 1, 0, 0]) }
            : {
                passed: false,
                faceCount: 2,
                rejectionReason: 'MULTIPLE_FACES',
                embeddingBase64: null,
                embeddingDim: null,
              },
        ),
      );
      await h.coordinator.handleTrackEvent({
        messageType: 'new',
        event: makeEvent(),
        after: {
          id: 'track-1',
          camera: camera.slug,
          frame_time: 30,
          label: 'person',
          score: 0.9,
          box: [100, 100, 220, 340],
        },
        isCreated: true,
        camera,
      });
      expect(h.submitAiResult).not.toHaveBeenCalled();
      expect(h.stateService.getMetrics().spatialReidHits).toBe(0);
      expect(h.enqueueFaceJob).toHaveBeenCalledTimes(scenario === 'different-face' ? 1 : 0);
      h.coordinator.onModuleDestroy();
    },
  );

  it('invalidates cached identity when collectionVersion increments, forcing fresh AWS recognition', async () => {
    const h = buildHarness();
    let now = 40_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const camera = makeCamera();
    const crop = Buffer.from('same-person-crop');
    const emb = encodeVector([1, 0, 0, 0]);

    const event1 = makeEvent({ id: '11111111-1111-4111-8111-111111111121', track_id: 't1' });
    h.getCroppedSnapshot.mockResolvedValue(crop);
    h.assess.mockResolvedValue(makeGateResult({ qualityScore: 0.9, embeddingBase64: emb }));

    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event1,
      after: { id: 't1', camera: 'cam_front', frame_time: 40, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    await h.coordinator.onRecognitionResult({
      eventId: event1.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't1',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      matchedKnownFaceId: aliceId,
      similarity: 0.95,
      disposition: 'ACCEPTED',
    });

    // Owner updates known_faces -> collectionVersion bumps to 2!
    h.setCollectionVersion(2);
    now += 1_000;

    const event2 = makeEvent({ id: '11111111-1111-4111-8111-111111111122', track_id: 't2' });
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event2,
      after: { id: 't2', camera: 'cam_front', frame_time: 41, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });

    // Must NOT hit stale collectionVersion=1 cache; must dispatch to AWS!
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(2);
    expect(h.stateService.getMetrics().sessionCacheHits).toBe(0);
    h.coordinator.onModuleDestroy();
  });

  it('allows single UNKNOWN recheck only on >= 0.15 quality jump', async () => {
    const h = buildHarness();
    let now = 50_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const camera = makeCamera();
    const emb = encodeVector([0, 0, 1, 0]);
    h.getCroppedSnapshot.mockResolvedValue(Buffer.from('crop'));

    const evUnknown = makeEvent({ id: '11111111-1111-4111-8111-111111111131', track_id: 't-unk' });
    h.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.6, embeddingBase64: emb }));
    now += 1_500;
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: evUnknown,
      after: { id: 't-unk', camera: 'cam_front', frame_time: 51, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    // Trigger dispatch on window elapsed
    now += 1_300;
    h.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.55, embeddingBase64: emb }));
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: evUnknown,
      after: { id: 't-unk', camera: 'cam_front', frame_time: 52, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);

    await h.coordinator.onRecognitionResult({
      eventId: evUnknown.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't-unk',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'UNKNOWN',
      disposition: 'ACCEPTED',
    });

    // Quality jump +0.10 (< 0.15) -> NO recheck
    now += 500;
    h.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.7, embeddingBase64: emb }));
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: evUnknown,
      after: { id: 't-unk', camera: 'cam_front', frame_time: 53, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);

    // Quality jump +0.20 (>= 0.15) -> recheck revision 2!
    now += 500;
    h.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.8, embeddingBase64: emb }));
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: evUnknown,
      after: { id: 't-unk', camera: 'cam_front', frame_time: 54, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    // An improved UNKNOWN sample opens its own Best-Shot window.
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);
    now += 1200;
    h.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.8, embeddingBase64: emb }));
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: evUnknown,
      after: {
        id: 't-unk',
        camera: 'cam_front',
        frame_time: now / 1000,
        label: 'person',
        score: 0.9,
      },
      isCreated: false,
      camera,
    });
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(2);
    expect(h.enqueueFaceJob).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 2 }));

    // Return UNKNOWN again -> second recheck blocked before sampling!
    await h.coordinator.onRecognitionResult({
      eventId: evUnknown.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't-unk',
      collectionVersion: 1,
      revision: 2,
      personStatus: 'UNKNOWN',
      disposition: 'ACCEPTED',
    });
    const assessCountBeforeBlockedUpdate = h.assess.mock.calls.length;
    now += 500;
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: evUnknown,
      after: { id: 't-unk', camera: 'cam_front', frame_time: 55, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.assess).toHaveBeenCalledTimes(assessCountBeforeBlockedUpdate);
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(2);
    expect(h.stateService.getMetrics().retriesDispatched).toBe(1);
    h.coordinator.onModuleDestroy();
  });

  it('allows bounded UNDETERMINED retries after cooldown on improved quality only up to maxRetries', async () => {
    const h = buildHarness();
    let now = 60_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const camera = makeCamera();
    const emb = encodeVector([0, 0, 1, 0]);
    h.getCroppedSnapshot.mockResolvedValue(Buffer.from('crop'));

    const evUndet = makeEvent({ id: '11111111-1111-4111-8111-111111111132', track_id: 't-und' });
    h.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.83, embeddingBase64: emb }));
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: evUndet,
      after: { id: 't-und', camera: 'cam_front', frame_time: 56, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);

    await h.coordinator.onRecognitionResult({
      eventId: evUndet.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't-und',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'UNDETERMINED',
      disposition: 'ACCEPTED',
    });

    // Within 4s cooldown -> skipped before sampling!
    const assessBeforeCooldown = h.assess.mock.calls.length;
    now += 2_000;
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: evUndet,
      after: { id: 't-und', camera: 'cam_front', frame_time: 58, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.assess).toHaveBeenCalledTimes(assessBeforeCooldown);
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);

    // After 4s cooldown with improved score -> retry 1 (revision 2)
    now += 2_500;
    h.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.9, embeddingBase64: emb }));
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: evUndet,
      after: { id: 't-und', camera: 'cam_front', frame_time: 60.5, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(2);
    expect(h.enqueueFaceJob).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 2 }));

    // Second UNDETERMINED -> after 4s cooldown with further improved score -> retry 2 (revision 3)
    await h.coordinator.onRecognitionResult({
      eventId: evUndet.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't-und',
      collectionVersion: 1,
      revision: 2,
      personStatus: 'UNDETERMINED',
      disposition: 'ACCEPTED',
    });
    now += 4_500;
    h.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.95, embeddingBase64: emb }));
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: evUndet,
      after: { id: 't-und', camera: 'cam_front', frame_time: 65, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(3);
    expect(h.enqueueFaceJob).toHaveBeenLastCalledWith(expect.objectContaining({ revision: 3 }));

    // Third UNDETERMINED -> maxRetries (2) exhausted -> blocked before sampling!
    await h.coordinator.onRecognitionResult({
      eventId: evUndet.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't-und',
      collectionVersion: 1,
      revision: 3,
      personStatus: 'UNDETERMINED',
      disposition: 'ACCEPTED',
    });
    const assessAfterExhaustion = h.assess.mock.calls.length;
    now += 5_000;
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: evUndet,
      after: { id: 't-und', camera: 'cam_front', frame_time: 70, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.assess).toHaveBeenCalledTimes(assessAfterExhaustion);
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(3);
    expect(h.stateService.getMetrics().retriesDispatched).toBe(2);
    h.coordinator.onModuleDestroy();
  });

  it('falls back cleanly to legacy immediate dispatch on isCreated when FACE_TRACK_OPTIMIZATION_ENABLED=false', async () => {
    const h = buildHarness({
      FACE_TRACK_OPTIMIZATION_ENABLED: 'false',
      FACE_JOB_TRANSPORT: 'bullmq',
    });
    const camera = makeCamera();
    const event = makeEvent();

    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event,
      after: {
        id: 'track-1',
        camera: 'cam_front',
        frame_time: 100,
        start_time: 100,
        label: 'person',
        score: 0.9,
      },
      isCreated: true,
      camera,
    });
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event,
      after: { id: 'track-1', camera: 'cam_front', frame_time: 101, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });

    expect(h.assess).not.toHaveBeenCalled();
    expect(h.faceQueueAdd).toHaveBeenCalledTimes(1);
    expect(h.faceQueueAdd).toHaveBeenCalledWith(
      'match_face',
      expect.objectContaining({
        eventId: event.id,
        trackId: 'track-1',
        cameraSlug: 'cam_front',
      }),
    );
    h.coordinator.onModuleDestroy();
  });

  it('checks face ambiguity before spatial Re-ID, keeps 0 additional AWS calls and flushes bestShot on end', async () => {
    const h = buildHarness();
    let now = 70_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const camera = makeCamera();

    const personCrop1 = await solidJpeg({ r: 20, g: 50, b: 220 }, { r: 25, g: 25, b: 30 });
    const personCrop2 = await solidJpeg({ r: 24, g: 54, b: 215 }, { r: 30, g: 30, b: 35 });

    // Track 1: bestShot has 0.65 (< 0.82 earlyDispatch), then 'end' arrives early at +200ms -> dispatches on end!
    const event1 = makeEvent({ id: '11111111-1111-4111-8111-111111111141', track_id: 't-end-1' });
    h.getCroppedSnapshot.mockResolvedValueOnce(personCrop1);
    h.assess.mockResolvedValueOnce(
      makeGateResult({ qualityScore: 0.65, embeddingBase64: encodeVector([1, 0, 0, 0]) }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event1,
      after: {
        id: 't-end-1',
        camera: 'cam_front',
        frame_time: 70,
        label: 'person',
        score: 0.9,
        box: [100, 100, 220, 340],
      },
      isCreated: true,
      camera,
    });
    expect(h.enqueueFaceJob).not.toHaveBeenCalled();

    now += 200;
    await h.coordinator.handleTrackEvent({
      messageType: 'end',
      event: event1,
      after: {
        id: 't-end-1',
        camera: 'cam_front',
        frame_time: 70.2,
        label: 'person',
        score: 0.9,
        box: [105, 100, 225, 340],
      },
      isCreated: false,
      camera,
    });
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);

    await h.coordinator.onRecognitionResult({
      eventId: event1.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't-end-1',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      matchedKnownFaceId: aliceId,
      matchedPersonName: 'Alice',
      similarity: 0.96,
      disposition: 'ACCEPTED',
    });

    // Track 2 returns facing away; the local gate checks for ambiguity before Re-ID.
    now += 1_000;
    const event2 = makeEvent({ id: '11111111-1111-4111-8111-111111111142', track_id: 't-reid-2' });
    h.getCroppedSnapshot.mockResolvedValueOnce(personCrop2);
    h.assess.mockResolvedValueOnce(
      makeGateResult({
        passed: false,
        faceCount: 0,
        rejectionReason: 'NO_FACE_DETECTED',
        embeddingBase64: null,
        embeddingDim: null,
      }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event2,
      after: {
        id: 't-reid-2',
        camera: 'cam_front',
        frame_time: 71.2,
        label: 'person',
        score: 0.91,
        box: [112, 102, 232, 342],
      },
      isCreated: true,
      camera,
    });

    expect(h.assess).toHaveBeenCalledTimes(2);
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1); // 0 AWS calls!
    expect(h.stateService.getMetrics().spatialReidHits).toBe(1);
    expect(h.submitAiResult).toHaveBeenCalledWith(
      event2.id,
      expect.objectContaining({
        personStatus: 'KNOWN',
        matchedKnownFaceId: aliceId,
        results: [
          expect.objectContaining({
            metadata: expect.objectContaining({
              provider: 'local-session-cache',
              cacheHit: true,
              matchMethod: 'spatial-appearance',
            }),
          }),
        ],
      }),
    );
    h.coordinator.onModuleDestroy();
  });

  it('caches a diverse single-person prototype bank from Track 1 and matches return angle with 0 AWS calls', async () => {
    const h = buildHarness({
      FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false',
      FACE_BEST_SHOT_WINDOW_MS: '1200',
      FACE_MIN_SAMPLE_INTERVAL_MS: '150',
      FACE_SESSION_CACHE_SIMILARITY_THRESHOLD: '0.52',
      FACE_SESSION_CACHE_MAX_PROTOTYPES: '5',
      FACE_SESSION_CACHE_PROTOTYPE_DEDUP_THRESHOLD: '0.92',
    });
    let now = 80_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const camera = makeCamera();

    const crop1 = await solidJpeg({ r: 20, g: 30, b: 180 }, { r: 20, g: 20, b: 20 });
    const crop2 = await solidJpeg({ r: 22, g: 32, b: 175 }, { r: 22, g: 22, b: 22 });
    const returnCrop = await solidJpeg({ r: 190, g: 160, b: 40 }, { r: 40, g: 40, b: 40 });
    const strangerCrop = await solidJpeg({ r: 10, g: 190, b: 20 }, { r: 20, g: 20, b: 20 });

    const protoAngle = encodeVector([0.3, 0.9539, 0, 0]);
    const protoBest = encodeVector([1, 0, 0, 0]);
    const returnVec = encodeVector([0.35, 0.9367, 0, 0]); // cos vs protoBest=0.35 (<0.52), vs protoAngle~0.998!
    const strangerVec = encodeVector([0, 0, 1, 0]);

    const event1 = makeEvent({ id: '11111111-1111-4111-8111-111111111151', track_id: 't1' });
    h.getCroppedSnapshot.mockResolvedValueOnce(crop1).mockResolvedValueOnce(crop2);
    h.assess
      .mockResolvedValueOnce(makeGateResult({ qualityScore: 0.72, embeddingBase64: protoAngle }))
      .mockResolvedValueOnce(makeGateResult({ qualityScore: 0.91, embeddingBase64: protoBest }));

    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event1,
      after: { id: 't1', camera: 'cam_front', frame_time: 80, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    now += 1_300;
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: event1,
      after: { id: 't1', camera: 'cam_front', frame_time: 81.3, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);

    await h.coordinator.onRecognitionResult({
      eventId: event1.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't1',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      matchedKnownFaceId: aliceId,
      matchedPersonName: 'Alice',
      similarity: 0.98,
      disposition: 'ACCEPTED',
    });

    // End Track 1 and wait 30 seconds (> spatialReidMaxGapMs 20s) with completely different clothes.
    now += 1_000;
    await h.coordinator.handleTrackEvent({
      messageType: 'end',
      event: event1,
      after: { id: 't1', camera: 'cam_front', frame_time: 82.3, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });

    now += 30_000;
    const event2 = makeEvent({ id: '11111111-1111-4111-8111-111111111152', track_id: 't2' });
    h.getCroppedSnapshot.mockResolvedValueOnce(returnCrop);
    h.assess.mockResolvedValueOnce(
      makeGateResult({ qualityScore: 0.65, embeddingBase64: returnVec }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event2,
      after: { id: 't2', camera: 'cam_front', frame_time: 112.3, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });

    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);
    expect(h.stateService.getMetrics().sessionCacheHits).toBe(1);
    expect(h.submitAiResult).toHaveBeenCalledWith(
      event2.id,
      expect.objectContaining({
        personStatus: 'KNOWN',
        matchedKnownFaceId: aliceId,
        results: [
          expect.objectContaining({
            metadata: expect.objectContaining({
              provider: 'local-session-cache',
              cacheHit: true,
              matchMethod: 'embedding',
            }),
          }),
        ],
      }),
    );

    // Unrelated stranger must still miss cache and dispatch to AWS after Best-Shot window closes.
    now += 1_000;
    const event3 = makeEvent({ id: '11111111-1111-4111-8111-111111111153', track_id: 't3' });
    h.getCroppedSnapshot.mockResolvedValueOnce(strangerCrop);
    h.assess.mockResolvedValueOnce(
      makeGateResult({ qualityScore: 0.85, embeddingBase64: strangerVec }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event3,
      after: { id: 't3', camera: 'cam_front', frame_time: 113.3, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    now += 1_300;
    await h.coordinator.handleTrackEvent({
      messageType: 'end',
      event: event3,
      after: { id: 't3', camera: 'cam_front', frame_time: 114.6, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.submitAiResult).toHaveBeenCalledTimes(1);
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(2);
    expect(h.enqueueFaceJob).toHaveBeenLastCalledWith(
      expect.objectContaining({ eventId: event3.id }),
    );
    h.coordinator.onModuleDestroy();
  });

  it('does not promote an UNKNOWN track via local-session-cache when a cached person later appears in its crop', async () => {
    const h = buildHarness({
      FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false',
      FACE_BEST_SHOT_WINDOW_MS: '1200',
      FACE_MIN_SAMPLE_INTERVAL_MS: '150',
      FACE_SESSION_CACHE_SIMILARITY_THRESHOLD: '0.52',
    });
    let now = 90_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const camera = makeCamera();

    const aliceCrop = await solidJpeg({ r: 20, g: 30, b: 180 }, { r: 20, g: 20, b: 20 });
    const strangerCrop = await solidJpeg({ r: 10, g: 190, b: 20 }, { r: 20, g: 20, b: 20 });
    const aliceVec = encodeVector([1, 0, 0, 0]);
    const strangerVec = encodeVector([0, 1, 0, 0]);

    // Track 1 primes session cache for Alice and ends cleanly.
    const event1 = makeEvent({ id: '11111111-1111-4111-8111-111111111161', track_id: 't1' });
    h.getCroppedSnapshot.mockResolvedValueOnce(aliceCrop);
    h.assess.mockResolvedValueOnce(
      makeGateResult({ qualityScore: 0.85, embeddingBase64: aliceVec }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event1,
      after: { id: 't1', camera: 'cam_front', frame_time: 90, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    now += 1_300;
    await h.coordinator.handleTrackEvent({
      messageType: 'end',
      event: event1,
      after: { id: 't1', camera: 'cam_front', frame_time: 91.3, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    await h.coordinator.onRecognitionResult({
      eventId: event1.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't1',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      matchedKnownFaceId: aliceId,
      matchedPersonName: 'Alice',
      similarity: 0.99,
      disposition: 'ACCEPTED',
    });

    // Track 2 is a stranger verified UNKNOWN by AWS.
    now += 1_000;
    const event2 = makeEvent({ id: '11111111-1111-4111-8111-111111111162', track_id: 't2' });
    h.getCroppedSnapshot.mockResolvedValueOnce(strangerCrop).mockResolvedValueOnce(strangerCrop);
    h.assess
      .mockResolvedValueOnce(makeGateResult({ qualityScore: 0.65, embeddingBase64: strangerVec }))
      .mockResolvedValueOnce(makeGateResult({ qualityScore: 0.65, embeddingBase64: strangerVec }));
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event2,
      after: { id: 't2', camera: 'cam_front', frame_time: 92.3, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    now += 1_300;
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: event2,
      after: { id: 't2', camera: 'cam_front', frame_time: 93.6, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    await h.coordinator.onRecognitionResult({
      eventId: event2.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't2',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'UNKNOWN',
      matchedKnownFaceId: null,
      matchedPersonName: null,
      similarity: 0.02,
      disposition: 'ACCEPTED',
    });

    // Later occlusion puts Alice's embedding into Track 2's crop; cache must not flip Track 2 to KNOWN.
    now += 1_000;
    h.getCroppedSnapshot.mockResolvedValueOnce(aliceCrop);
    h.assess.mockResolvedValueOnce(
      makeGateResult({ qualityScore: 0.66, embeddingBase64: aliceVec }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: event2,
      after: { id: 't2', camera: 'cam_front', frame_time: 94.6, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });

    expect(h.stateService.getMetrics().sessionCacheHits).toBe(0);
    expect(h.submitAiResult).not.toHaveBeenCalled();
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(2);
    expect(h.stateService.get('cam_front', 't2', now)?.state).toBe('UNKNOWN');
    h.coordinator.onModuleDestroy();
  });

  it('does not match a concurrent COLLECTING track while an active KNOWN track on the same camera owns that face', async () => {
    const h = buildHarness({
      FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false',
      FACE_BEST_SHOT_WINDOW_MS: '1200',
      FACE_MIN_SAMPLE_INTERVAL_MS: '150',
      FACE_SESSION_CACHE_SIMILARITY_THRESHOLD: '0.52',
    });
    let now = 100_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const camera = makeCamera();

    const crop1 = await solidJpeg({ r: 20, g: 30, b: 180 }, { r: 20, g: 20, b: 20 });
    const crop2 = await solidJpeg({ r: 10, g: 190, b: 20 }, { r: 20, g: 20, b: 20 });
    const aliceVec = encodeVector([1, 0, 0, 0]);

    // Track 1 is active (endedAt === null) and KNOWN as Alice.
    const event1 = makeEvent({ id: '11111111-1111-4111-8111-111111111171', track_id: 't1' });
    h.getCroppedSnapshot.mockResolvedValueOnce(crop1).mockResolvedValueOnce(crop1);
    h.assess
      .mockResolvedValueOnce(makeGateResult({ qualityScore: 0.85, embeddingBase64: aliceVec }))
      .mockResolvedValueOnce(makeGateResult({ qualityScore: 0.85, embeddingBase64: aliceVec }));
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event1,
      after: { id: 't1', camera: 'cam_front', frame_time: 100, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    now += 1_300;
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: event1,
      after: { id: 't1', camera: 'cam_front', frame_time: 101.3, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    await h.coordinator.onRecognitionResult({
      eventId: event1.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't1',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      matchedKnownFaceId: aliceId,
      matchedPersonName: 'Alice',
      similarity: 0.99,
      disposition: 'ACCEPTED',
    });

    // Concurrent Track 2 cannot claim Alice from local cache while Track 1 is still active.
    now += 500;
    const event2 = makeEvent({ id: '11111111-1111-4111-8111-111111111172', track_id: 't2' });
    h.getCroppedSnapshot.mockResolvedValueOnce(crop2);
    h.assess.mockResolvedValueOnce(
      makeGateResult({ qualityScore: 0.8, embeddingBase64: aliceVec }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event2,
      after: { id: 't2', camera: 'cam_front', frame_time: 101.8, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    now += 1_300;
    await h.coordinator.handleTrackEvent({
      messageType: 'end',
      event: event2,
      after: { id: 't2', camera: 'cam_front', frame_time: 103.1, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });

    expect(h.stateService.getMetrics().sessionCacheHits).toBe(0);
    expect(h.submitAiResult).not.toHaveBeenCalled();
    expect(h.enqueueFaceJob).toHaveBeenCalledTimes(2);
    expect(h.enqueueFaceJob).toHaveBeenLastCalledWith(
      expect.objectContaining({ eventId: event2.id }),
    );
    h.coordinator.onModuleDestroy();
  });

  it('caps concurrent per-camera assess calls and prioritizes samplesCollected === 0 with oldest attempt tie-break', async () => {
    let now = 10_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const h = buildHarness({
      FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA: '2',
      FACE_REQUIRE_TIMESTAMPED_FRAME: 'true',
      FACE_MIN_SAMPLE_INTERVAL_MS: '150',
      FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false',
      FACE_BEST_SHOT_WINDOW_MS: '4000',
    });
    const camera = makeCamera();

    // Seed t1 with 1 collected sample (oldest lastSampleAttemptAt = 10_000).
    h.getTimestampedPersonCrop.mockResolvedValueOnce(Buffer.from('crop-t1'));
    h.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.6 }));
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111201', track_id: 't1' }),
      after: { id: 't1', camera: 'cam_front', frame_time: 10, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    expect(h.stateService.get('cam_front', 't1', now)?.samplesCollected).toBe(1);

    // Seed t2, t3, t4 with 0 collected samples (crop unavailable at registration).
    h.getTimestampedPersonCrop.mockResolvedValue(null);
    for (const [idx, trackId] of (['t2', 't3', 't4'] as const).entries()) {
      now = 10_050 + idx * 50;
      await h.coordinator.handleTrackEvent({
        messageType: 'new',
        event: makeEvent({
          id: `11111111-1111-4111-8111-11111111120${idx + 2}`,
          track_id: trackId,
        }),
        after: {
          id: trackId,
          camera: 'cam_front',
          frame_time: now / 1000,
          label: 'person',
          score: 0.9,
        },
        isCreated: true,
        camera,
      });
    }

    now = 10_500;
    const resolvers: Array<(res: FaceQualityGateResult) => void> = [];
    const assessedCrops: string[] = [];
    let notifyAssessed: (() => void) | null = null;
    const waitForAssessCount = (count: number): Promise<void> =>
      assessedCrops.length >= count
        ? Promise.resolve()
        : new Promise((resolve) => {
            notifyAssessed = () => {
              if (assessedCrops.length >= count) {
                notifyAssessed = null;
                resolve();
              }
            };
          });
    // Let t3 reach the quality gate while the earlier-selected t2 crop is still pending.
    let releaseOlderCrop!: () => void;
    const olderCropReady = new Promise<void>((resolve) => {
      releaseOlderCrop = resolve;
    });
    h.getTimestampedPersonCrop.mockClear().mockImplementation(async (_cam, trackId) => {
      if (trackId === 't2') await olderCropReady;
      return Buffer.from(`crop-${trackId}`);
    });
    h.assess.mockImplementation(
      (buf) =>
        new Promise((resolve): void => {
          assessedCrops.push(buf.toString('utf8'));
          resolvers.push(resolve);
          notifyAssessed?.();
        }),
    );

    // t1 is listed first and has the oldest attempt, but t2 & t3 have samplesCollected === 0.
    // Cap=2 runs only [t2, t3] and leaves t4/t1 waiting.
    const batch1 = h.coordinator.sampleAvailableFrame('cam_front', ['t1', 't2', 't3', 't4']);
    await waitForAssessCount(1);
    releaseOlderCrop();
    await waitForAssessCount(2);
    expect(h.getTimestampedPersonCrop.mock.calls.map(([, trackId]) => trackId)).toEqual([
      't2',
      't3',
    ]);
    expect([...assessedCrops].sort()).toEqual(['crop-t2', 'crop-t3']);

    // Concurrent frame arrival while 2 slots are occupied must not exceed cap=2.
    await h.coordinator.sampleAvailableFrame('cam_front', ['t1', 't2', 't3', 't4']);
    expect(h.getTimestampedPersonCrop).toHaveBeenCalledTimes(2);
    expect(assessedCrops).toHaveLength(2);

    resolvers[0]!(makeGateResult({ qualityScore: 0.7 }));
    resolvers[1]!(makeGateResult({ qualityScore: 0.75 }));
    await batch1;

    // Next frame: t4 still has samplesCollected === 0 (priority), and t1 has oldest attempt among samplesCollected >= 1.
    now = 10_700;
    const batch2 = h.coordinator.sampleAvailableFrame('cam_front', ['t2', 't3', 't1', 't4']);
    await waitForAssessCount(4);
    expect(h.getTimestampedPersonCrop.mock.calls.map(([, trackId]) => trackId)).toEqual([
      't2',
      't3',
      't4',
      't1',
    ]);
    expect(assessedCrops.slice(2).sort()).toEqual(['crop-t1', 'crop-t4']);
    resolvers[2]!(makeGateResult({ qualityScore: 0.8 }));
    resolvers[3]!(makeGateResult({ qualityScore: 0.8 }));
    await batch2;
    h.coordinator.onModuleDestroy();
  });

  it('merges delayed-end absent KNOWN track via live-frame absence while refusing active-in-live-frame tailgating', async () => {
    const now = 4_000;
    jest.spyOn(Date, 'now').mockReturnValue(now);
    let liveObjects: Array<{ id: string; box: number[]; observedAt: number }> = [];
    const tracker = {
      getCanonicalTrackId: (_cam: string, id: string) => id,
      frames: {
        get: () => [{ frameTime: now - 50, objects: liveObjects }],
      },
    } as unknown as FrigateDetectionTrackerService;
    const h = buildHarness({}, tracker);
    const camera = makeCamera();
    const box = [100, 100, 220, 340];
    const crop = await solidJpeg({ r: 20, g: 40, b: 220 }, { r: 30, g: 30, b: 30 });

    const { record } = h.stateService.getOrCreate(
      {
        cameraSlug: 'cam_front',
        trackId: 'track-old',
        eventId: makeEvent().id,
        cameraId: camera.id,
        ownerScopeId: camera.owner_user_id!,
        collectionVersion: 1,
        sourceSessionId: 'old-source',
      },
      2_000,
    );
    h.stateService.markKnownFromLocalCache(record, aliceId, 'Alice', 1, box, 2_000);
    expect(record.endedAt).toBeNull();
    h.sessionCache.upsertKnown(
      { ownerScopeId: camera.owner_user_id!, cameraSlug: 'cam_front', collectionVersion: 1 },
      {
        knownFaceId: aliceId,
        personName: 'Alice',
        trackId: 'track-old',
        embedding: new Float32Array([1, 0, 0, 0]),
        appearanceSignature: await computeAppearanceSignature(crop),
        lastBox: box,
        confirmedAt: 2_000,
        endedAt: null,
      },
      2_000,
    );
    h.getTimestampedPersonCrop.mockResolvedValue(crop);
    const after = {
      id: 'track-new',
      camera: 'cam_front',
      frame_time: 4,
      label: 'person',
      score: 0.9,
      box,
    };

    // Active-in-live-frame tailgating: track-old is STILL in liveObjects -> MUST NOT merge!
    liveObjects = [
      { id: 'track-old', box, observedAt: now - 50 },
      { id: 'track-new', box, observedAt: now - 50 },
    ];
    h.assess.mockResolvedValue(makeGateResult());
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();

    // Delayed-end absent track: track-old disappeared from liveObjects (only track-new present) -> merges!
    liveObjects = [{ id: 'track-new', box, observedAt: now - 50 }];
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBe(
      'frigate:cam_front:track-old',
    );

    // Bounded frame wait also triggers for absent KNOWN track when crop arrives on retry.
    h.getTimestampedPersonCrop.mockResolvedValueOnce(null);
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera, 250)).resolves.toBe(
      'frigate:cam_front:track-old',
    );

    // NO_FACE_DETECTED alone in live frame merges safely.
    h.assess.mockResolvedValue(
      makeGateResult({ passed: false, faceCount: 0, rejectionReason: 'NO_FACE_DETECTED' }),
    );
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBe(
      'frigate:cam_front:track-old',
    );

    // NO_FACE_DETECTED when a bystander is also in live frame MUST NOT merge.
    liveObjects = [
      { id: 'track-new', box, observedAt: now - 50 },
      { id: 'track-bystander', box: [400, 100, 520, 340], observedAt: now - 50 },
    ];
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();

    // Distinct face MUST NOT merge even when track-old is absent.
    liveObjects = [{ id: 'track-new', box, observedAt: now - 50 }];
    h.assess.mockResolvedValue(makeGateResult({ embeddingBase64: encodeVector([0, 1, 0, 0]) }));
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();
    h.coordinator.onModuleDestroy();
  });

  it('merges recent ended KNOWN track without stabilizer canonical link while rejecting unverified small faces and strangers', async () => {
    const now = 5_000;
    jest.spyOn(Date, 'now').mockReturnValue(now);
    let liveObjects: Array<{ id: string; box: number[]; observedAt: number }> = [
      { id: 'track-new', box: [100, 100, 220, 340], observedAt: now - 50 },
    ];
    const tracker = {
      getCanonicalTrackId: (_cam: string, id: string) => id,
      frames: {
        get: () => [{ frameTime: now - 50, objects: liveObjects }],
      },
    } as unknown as FrigateDetectionTrackerService;
    const h = buildHarness({}, tracker);
    const camera = makeCamera();
    const box = [100, 100, 220, 340];
    const crop = await solidJpeg({ r: 20, g: 40, b: 220 }, { r: 30, g: 30, b: 30 });
    const strangerCrop = await solidJpeg({ r: 220, g: 30, b: 20 }, { r: 240, g: 240, b: 240 });

    const { record } = h.stateService.getOrCreate(
      {
        cameraSlug: 'cam_front',
        trackId: 'track-old',
        eventId: makeEvent().id,
        cameraId: camera.id,
        ownerScopeId: camera.owner_user_id!,
        collectionVersion: 1,
        sourceSessionId: 'old-source',
      },
      1_000,
    );
    h.stateService.markKnownFromLocalCache(record, aliceId, 'Alice', 1, box, 1_000);
    record.endedAt = 2_000;
    h.sessionCache.upsertKnown(
      { ownerScopeId: camera.owner_user_id!, cameraSlug: 'cam_front', collectionVersion: 1 },
      {
        knownFaceId: aliceId,
        personName: 'Alice',
        trackId: 'track-old',
        embedding: new Float32Array([1, 0, 0, 0]),
        appearanceSignature: await computeAppearanceSignature(crop),
        lastBox: box,
        confirmedAt: 1_000,
        endedAt: 2_000,
      },
      1_000,
    );
    const after = {
      id: 'track-new',
      camera: 'cam_front',
      frame_time: 5,
      label: 'person',
      score: 0.9,
      box,
    };

    // Matching spatial+appearance+embedding without canonical link -> merges!
    h.getTimestampedPersonCrop.mockResolvedValue(crop);
    h.assess.mockResolvedValue(makeGateResult());
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBe(
      'frigate:cam_front:track-old',
    );

    // NO_FACE_DETECTED alone in live frame -> merges!
    h.assess.mockResolvedValue(
      makeGateResult({ passed: false, faceCount: 0, rejectionReason: 'NO_FACE_DETECTED' }),
    );
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBe(
      'frigate:cam_front:track-old',
    );

    // FACE_TOO_SMALL (faceCount === 1, !passed) without canonical link -> rejected!
    h.assess.mockResolvedValue(
      makeGateResult({ passed: false, faceCount: 1, rejectionReason: 'FACE_TOO_SMALL' }),
    );
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();

    // Stranger appearance or stranger face -> rejected!
    h.assess.mockResolvedValue(makeGateResult({ embeddingBase64: encodeVector([0, 1, 0, 0]) }));
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();

    h.getTimestampedPersonCrop.mockResolvedValue(strangerCrop);
    h.assess.mockResolvedValue(makeGateResult());
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();

    // Multi-person frame with NO_FACE_DETECTED -> rejected!
    liveObjects = [
      { id: 'track-new', box, observedAt: now - 50 },
      { id: 'track-other', box: [400, 100, 520, 340], observedAt: now - 50 },
    ];
    h.getTimestampedPersonCrop.mockResolvedValue(crop);
    h.assess.mockResolvedValue(
      makeGateResult({ passed: false, faceCount: 0, rejectionReason: 'NO_FACE_DETECTED' }),
    );
    await expect(h.coordinator.resolveContinuationDedupKey(after, camera)).resolves.toBeNull();
    h.coordinator.onModuleDestroy();
  });

  it('re-identifies absent KNOWN track via spatial+appearance during delayed end while blocking live tailgating', async () => {
    let now = 50_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    let liveObjects: Array<{ id: string; box: number[]; observedAt: number }> = [];
    const tracker = {
      getCanonicalTrackId: (_cam: string, id: string) => id,
      frames: {
        get: () => [{ frameTime: now - 20, objects: liveObjects }],
      },
    } as unknown as FrigateDetectionTrackerService;
    const h = buildHarness({ FACE_REQUIRE_TIMESTAMPED_FRAME: 'true' }, tracker);
    const camera = makeCamera();
    const box = [100, 100, 220, 340];
    const aliceCrop = await solidJpeg({ r: 20, g: 40, b: 220 }, { r: 30, g: 30, b: 30 });

    const event1 = makeEvent({ id: '11111111-1111-4111-8111-111111111301', track_id: 't-live-1' });
    liveObjects = [{ id: 't-live-1', box, observedAt: now - 20 }];
    h.getTimestampedPersonCrop.mockResolvedValueOnce(aliceCrop);
    h.assess.mockResolvedValueOnce(
      makeGateResult({ qualityScore: 0.9, embeddingBase64: encodeVector([1, 0, 0, 0]) }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event1,
      after: {
        id: 't-live-1',
        camera: 'cam_front',
        frame_time: 50,
        label: 'person',
        score: 0.9,
        box,
      },
      isCreated: true,
      camera,
    });
    await h.coordinator.onRecognitionResult({
      eventId: event1.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't-live-1',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      matchedKnownFaceId: aliceId,
      matchedPersonName: 'Alice',
      similarity: 0.98,
      disposition: 'ACCEPTED',
    });

    // t-live-1 did NOT receive MQTT end yet, AND is STILL in liveObjects -> t-tailgater MUST NOT Re-ID!
    now += 1_000;
    liveObjects = [
      { id: 't-live-1', box, observedAt: now - 20 },
      { id: 't-tailgater', box: [110, 105, 230, 345], observedAt: now - 20 },
    ];
    h.getTimestampedPersonCrop.mockResolvedValueOnce(aliceCrop);
    h.assess.mockResolvedValueOnce(
      makeGateResult({
        passed: false,
        faceCount: 0,
        rejectionReason: 'NO_FACE_DETECTED',
        embeddingBase64: null,
        embeddingDim: null,
      }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111302', track_id: 't-tailgater' }),
      after: {
        id: 't-tailgater',
        camera: 'cam_front',
        frame_time: 51,
        label: 'person',
        score: 0.9,
        box: [110, 105, 230, 345],
      },
      isCreated: true,
      camera,
    });
    expect(h.stateService.getMetrics().spatialReidHits).toBe(0);

    // Now t-live-1 disappears from liveObjects (still endedAt === null), t-return arrives alone -> Re-ID hits!
    now += 1_000;
    liveObjects = [{ id: 't-return', box: [108, 102, 228, 342], observedAt: now - 20 }];
    const event3 = makeEvent({ id: '11111111-1111-4111-8111-111111111303', track_id: 't-return' });
    h.getTimestampedPersonCrop.mockResolvedValueOnce(aliceCrop);
    h.assess.mockResolvedValueOnce(
      makeGateResult({
        passed: false,
        faceCount: 0,
        rejectionReason: 'NO_FACE_DETECTED',
        embeddingBase64: null,
        embeddingDim: null,
      }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: event3,
      after: {
        id: 't-return',
        camera: 'cam_front',
        frame_time: 52,
        label: 'person',
        score: 0.9,
        box: [108, 102, 228, 342],
      },
      isCreated: true,
      camera,
    });
    expect(h.stateService.getMetrics().spatialReidHits).toBe(1);
    expect(h.submitAiResult).toHaveBeenCalledWith(
      event3.id,
      expect.objectContaining({
        personStatus: 'KNOWN',
        matchedKnownFaceId: aliceId,
      }),
    );
    h.coordinator.onModuleDestroy();
  });

  it('serializes per-camera assess calls to 1 concurrent call by default', async () => {
    let now = 15_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const h = buildHarness({
      FACE_REQUIRE_TIMESTAMPED_FRAME: 'true',
      FACE_MIN_SAMPLE_INTERVAL_MS: '150',
      FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false',
      FACE_BEST_SHOT_WINDOW_MS: '4000',
    });
    const camera = makeCamera();
    h.getTimestampedPersonCrop.mockResolvedValue(null);
    for (const [idx, trackId] of (['t1', 't2'] as const).entries()) {
      await h.coordinator.handleTrackEvent({
        messageType: 'new',
        event: makeEvent({
          id: `11111111-1111-4111-8111-11111111140${idx + 1}`,
          track_id: trackId,
        }),
        after: {
          id: trackId,
          camera: 'cam_front',
          frame_time: now / 1000,
          label: 'person',
          score: 0.9,
        },
        isCreated: true,
        camera,
      });
    }

    now = 15_200;
    const resolvers: Array<(res: FaceQualityGateResult) => void> = [];
    const assessedOrder: string[] = [];
    let notifyAssess: (() => void) | null = null;
    const waitForAssessCount = (count: number): Promise<void> =>
      assessedOrder.length >= count
        ? Promise.resolve()
        : new Promise((resolve) => {
            notifyAssess = (): void => {
              if (assessedOrder.length >= count) {
                notifyAssess = null;
                resolve();
              }
            };
          });
    h.getTimestampedPersonCrop.mockImplementation(async (_cam, trackId) =>
      Buffer.from(`crop-${trackId}`),
    );
    h.assess.mockImplementation(
      (buf) =>
        new Promise((resolve) => {
          assessedOrder.push(buf.toString('utf8'));
          resolvers.push(resolve);
          notifyAssess?.();
        }),
    );

    const batch1 = h.coordinator.sampleAvailableFrame('cam_front', ['t1', 't2']);
    await waitForAssessCount(1);
    expect(assessedOrder).toEqual(['crop-t1']);
    await h.coordinator.sampleAvailableFrame('cam_front', ['t1', 't2']);
    expect(assessedOrder).toEqual(['crop-t1']);

    resolvers[0]!(makeGateResult({ qualityScore: 0.7 }));
    await batch1;

    now = 15_400;
    const batch2 = h.coordinator.sampleAvailableFrame('cam_front', ['t1', 't2']);
    await waitForAssessCount(2);
    resolvers[1]!(makeGateResult({ qualityScore: 0.75 }));
    await batch2;
    expect(assessedOrder).toEqual(['crop-t1', 'crop-t2']);
    h.coordinator.onModuleDestroy();
  });

  it('chains 3-fragment continuations (track1 -> track2 -> track3) onto the root event dedup_key', async () => {
    let now = 20_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const canonicalMap: Record<string, string> = {
      'track-1': 'track-1',
      'track-2': 'track-1',
      'track-3': 'track-2',
    };
    const tracker = {
      getCanonicalTrackId: (_cam: string, id: string) => canonicalMap[id] ?? id,
      frames: {
        get: () => [],
      },
    } as unknown as FrigateDetectionTrackerService;
    const h = buildHarness({ FACE_REQUIRE_TIMESTAMPED_FRAME: 'true' }, tracker);
    const camera = makeCamera();
    const box = [100, 100, 220, 340];
    const aliceCrop = await solidJpeg({ r: 20, g: 40, b: 220 }, { r: 30, g: 30, b: 30 });
    const rootDedupKey = 'frigate:cam_front:track-1';
    const rootEvent = makeEvent({
      id: '11111111-1111-4111-8111-111111111501',
      track_id: 'track-1',
      dedup_key: rootDedupKey,
    });

    // Fragment 1: recognized as Alice, then ends.
    h.getTimestampedPersonCrop.mockResolvedValue(aliceCrop);
    h.assess.mockResolvedValue(
      makeGateResult({ qualityScore: 0.9, embeddingBase64: encodeVector([1, 0, 0, 0]) }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: rootEvent,
      after: {
        id: 'track-1',
        camera: 'cam_front',
        frame_time: 20,
        label: 'person',
        score: 0.9,
        box,
      },
      isCreated: true,
      camera,
    });
    await h.coordinator.onRecognitionResult({
      eventId: rootEvent.id,
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 'track-1',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      matchedKnownFaceId: aliceId,
      matchedPersonName: 'Alice',
      similarity: 0.97,
      disposition: 'ACCEPTED',
    });
    now += 1_000;
    await h.coordinator.handleTrackEvent({
      messageType: 'end',
      event: rootEvent,
      after: {
        id: 'track-1',
        camera: 'cam_front',
        frame_time: 21,
        label: 'person',
        score: 0.9,
        box,
      },
      isCreated: false,
      camera,
    });

    // Fragment 2: merges onto rootEvent, becomes KNOWN via local cache, then ends.
    now += 500;
    const after2 = {
      id: 'track-2',
      camera: 'cam_front',
      frame_time: 21.5,
      label: 'person',
      score: 0.9,
      box,
    };
    await expect(h.coordinator.resolveContinuationDedupKey(after2, camera)).resolves.toBe(
      rootDedupKey,
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: rootEvent,
      after: after2,
      isCreated: false,
      camera,
    });
    expect(h.stateService.get('cam_front', 'track-2', now)?.eventDedupKey).toBe(rootDedupKey);
    now += 1_000;
    await h.coordinator.handleTrackEvent({
      messageType: 'end',
      event: rootEvent,
      after: { ...after2, frame_time: 22.5 },
      isCreated: false,
      camera,
    });

    // Fragment 3: matches fragment 2 (both with canonical -> track-2 and without canonical fallback)
    // and MUST resolve to rootDedupKey rather than frigate:cam_front:track-2.
    now += 500;
    const after3 = {
      id: 'track-3',
      camera: 'cam_front',
      frame_time: 23,
      label: 'person',
      score: 0.9,
      box,
    };
    await expect(h.coordinator.resolveContinuationDedupKey(after3, camera)).resolves.toBe(
      rootDedupKey,
    );
    canonicalMap['track-3'] = 'track-3';
    await expect(h.coordinator.resolveContinuationDedupKey(after3, camera)).resolves.toBe(
      rootDedupKey,
    );
    h.coordinator.onModuleDestroy();
  });

  it('resolves brief live-frame overlap within bounded wait while rejecting active-throughout tailgating', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(4_000);
      const box = [100, 100, 220, 340];
      let liveIds: string[] = ['track-old', 'track-new'];
      const tracker = {
        getCanonicalTrackId: (_cam: string, id: string) => id,
        frames: {
          get: () => {
            const now = Date.now();
            return [
              {
                frameTime: now - 50,
                objects: liveIds.map((id) => ({ id, box, observedAt: now - 50 })),
              },
            ];
          },
        },
      } as unknown as FrigateDetectionTrackerService;
      const h = buildHarness({}, tracker);
      const camera = makeCamera();
      const crop = await solidJpeg({ r: 20, g: 40, b: 220 }, { r: 30, g: 30, b: 30 });

      const { record } = h.stateService.getOrCreate(
        {
          cameraSlug: 'cam_front',
          trackId: 'track-old',
          eventId: makeEvent().id,
          eventDedupKey: 'frigate:cam_front:track-old',
          cameraId: camera.id,
          ownerScopeId: camera.owner_user_id!,
          collectionVersion: 1,
          sourceSessionId: 'old-source',
        },
        2_000,
      );
      h.stateService.markKnownFromLocalCache(record, aliceId, 'Alice', 1, box, 2_000);
      h.sessionCache.upsertKnown(
        { ownerScopeId: camera.owner_user_id!, cameraSlug: 'cam_front', collectionVersion: 1 },
        {
          knownFaceId: aliceId,
          personName: 'Alice',
          trackId: 'track-old',
          embedding: new Float32Array([1, 0, 0, 0]),
          appearanceSignature: await computeAppearanceSignature(crop),
          lastBox: box,
          confirmedAt: 2_000,
          endedAt: null,
        },
        2_000,
      );
      h.getTimestampedPersonCrop.mockResolvedValue(crop);
      h.assess.mockResolvedValue(makeGateResult());
      const after = {
        id: 'track-new',
        camera: 'cam_front',
        frame_time: 4,
        label: 'person',
        score: 0.9,
        box,
      };

      // Case 1: Brief overlap at attempt 0, resolved by attempt 1 (+250ms) when track-old leaves live frame.
      const briefOverlapPromise = h.coordinator.resolveContinuationDedupKey(after, camera, 1000);
      await jest.advanceTimersByTimeAsync(0);
      expect(h.assess).not.toHaveBeenCalled();

      liveIds = ['track-new'];
      await jest.advanceTimersByTimeAsync(250);
      await expect(briefOverlapPromise).resolves.toBe('frigate:cam_front:track-old');
      expect(h.assess).toHaveBeenCalledTimes(1);

      // Case 2: Active-throughout tailgating (track-old stays in live frame across all 1000ms checks) -> null.
      h.assess.mockClear();
      liveIds = ['track-old', 'track-new'];
      const tailgatingPromise = h.coordinator.resolveContinuationDedupKey(after, camera, 1000);
      await jest.advanceTimersByTimeAsync(1000);
      await expect(tailgatingPromise).resolves.toBeNull();
      expect(h.assess).not.toHaveBeenCalled();

      // Case 3: waitForFrameMs = 0 (P1) returns immediately with 0 waits.
      await expect(h.coordinator.resolveContinuationDedupKey(after, camera, 0)).resolves.toBeNull();
      h.coordinator.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('skips continuation resolution and clears pending best-shot timer when M1 face is disabled', async () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(10_000);
      const h = buildHarness({
        FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false',
        FACE_BEST_SHOT_WINDOW_MS: '4000',
      });
      const disabledCamera = makeCamera({ ai_m1_face_enabled: false });
      const after = {
        id: 'track-m1-disabled',
        camera: 'cam_front',
        frame_time: 10,
        label: 'person',
        score: 0.9,
      };

      await expect(
        h.coordinator.resolveContinuationDedupKey(after, disabledCamera),
      ).resolves.toBeNull();
      expect(h.assess).not.toHaveBeenCalled();

      // Start an enabled track first so a window timer is scheduled, then toggle M1 off.
      h.getCroppedSnapshot.mockResolvedValue(Buffer.from('crop'));
      h.assess.mockResolvedValue(makeGateResult({ qualityScore: 0.7 }));
      await h.coordinator.handleTrackEvent({
        messageType: 'new',
        event: makeEvent({ track_id: 'track-m1-disabled' }),
        after,
        isCreated: true,
        camera: makeCamera({ ai_m1_face_enabled: true }),
      });

      h.assess.mockClear();
      await h.coordinator.handleTrackEvent({
        messageType: 'update',
        event: makeEvent({ track_id: 'track-m1-disabled' }),
        after,
        isCreated: false,
        camera: disabledCamera,
      });
      await jest.advanceTimersByTimeAsync(5_000);

      expect(h.assess).not.toHaveBeenCalled();
      expect(h.enqueueFaceJob).not.toHaveBeenCalled();
      h.coordinator.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects ineligible/ambiguous samples, caps in-flight and sampleInputs, and handles locks/ends during sampling', async () => {
    let now = 200_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const tracker = {
      getCanonicalTrackId: (_cam: string, id: string) => id,
      getActiveDetections: () => [
        { id: 't-ambig', box: [0.1, 0.1, 0.4, 0.8] },
        { id: 'other-person', box: [0.5, 0.1, 0.8, 0.8] },
      ],
      frames: { get: () => [] },
    } as unknown as FrigateDetectionTrackerService;
    const h = buildHarness(
      {
        FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false',
        FACE_BEST_SHOT_WINDOW_MS: '1000',
        FACE_BEST_SHOT_MAX_SAMPLES: '1',
        FACE_MIN_SAMPLE_INTERVAL_MS: '100',
        FACE_REQUIRE_TIMESTAMPED_FRAME: 'false',
      },
      tracker,
    );
    const camera = makeCamera();

    // Ineligible events: RESOLVED status & non-person isCreated event
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ status: 'RESOLVED' }),
      after: { id: 't-res', camera: 'cam_front', frame_time: 200, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ event_type: 'FALL_DETECTED' }),
      after: { id: 't-fall', camera: 'cam_front', frame_time: 200, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    expect(h.assess).not.toHaveBeenCalled();

    // sampleAvailableFrame removes stale expired tracks from sampleInputs
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111601', track_id: 't-exp' }),
      after: { id: 't-exp', camera: 'cam_front', frame_time: 200, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    now += 200_000;
    await expect(
      h.coordinator.sampleAvailableFrame('cam_front', ['t-exp', 't-exp']),
    ).resolves.toBeUndefined();

    // AMBIGUOUS_FACE_OWNER rejection on sampleTrack
    const getTimestampedPersonContext = jest.fn(() => ({
      capturedAt: now,
      trackId: 't-ambig',
      cropRegion: { x: 0, y: 0, width: 1, height: 1 },
      persons: [
        { trackId: 't-ambig', boundingBox: { x: 0.05, y: 0.1, width: 0.3, height: 0.8 } },
        { trackId: 'bystander', boundingBox: { x: 0.5, y: 0.1, width: 0.3, height: 0.8 } },
      ],
    }));
    const getRecognitionHead = jest.fn(async (buf: Buffer) => ({
      imageBuffer: buf,
      heightFraction: 0.5,
    }));
    Object.assign(
      (h.coordinator as unknown as { frigateMedia: Record<string, unknown> }).frigateMedia,
      { getTimestampedPersonContext, getRecognitionHead },
    );
    h.getTimestampedPersonCrop.mockResolvedValueOnce(Buffer.from('ambig-crop'));
    h.assess.mockResolvedValueOnce(
      makeGateResult({ boundingBox: { x: 0.6, y: 0.2, width: 0.1, height: 0.2 } }),
    );
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({
        id: '11111111-1111-4111-8111-111111111602',
        track_id: 't-ambig',
        dedup_key: undefined,
      }),
      after: {
        id: 't-ambig',
        camera: 'cam_front',
        frame_time: 400,
        start_time: 400,
        label: 'person',
        score: 0.9,
      },
      isCreated: true,
      camera,
    });
    expect(h.stateService.getMetrics().gateRejected).toBeGreaterThanOrEqual(1);

    // Advance past minSampleIntervalMs (100ms), start in-flight assess, verify concurrent track is capped,
    // and lock t-ambig as KNOWN before assess resolves.
    now += 200;
    let resolveLockAssess!: (val: FaceQualityGateResult) => void;
    let enteredAssess!: () => void;
    const assessEntered = new Promise<void>((resolve) => {
      enteredAssess = resolve;
    });
    h.getTimestampedPersonCrop.mockResolvedValueOnce(Buffer.from('lock-crop'));
    h.assess.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveLockAssess = resolve;
          enteredAssess();
        }),
    );
    const inFlightSample = h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: makeEvent({
        id: '11111111-1111-4111-8111-111111111603',
        track_id: 't-ambig',
        dedup_key: 'frigate:cam_front:t-ambig',
      }),
      after: { id: 't-ambig', camera: 'cam_front', frame_time: 401, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    await assessEntered;

    // While t-ambig is in flight (cap=1), another track on the same camera does not start assess
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111604', track_id: 't-blocked' }),
      after: { id: 't-blocked', camera: 'cam_front', frame_time: 401, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    expect(h.assess).toHaveBeenCalledTimes(2);

    const recAmbig = h.stateService.get('cam_front', 't-ambig', now)!;
    recAmbig.state = 'KNOWN';
    resolveLockAssess(
      makeGateResult({ boundingBox: { x: 0.15, y: 0.2, width: 0.1, height: 0.2 } }),
    );
    await inFlightSample;

    // STALE onRecognitionResult is ignored
    await h.coordinator.onRecognitionResult({
      eventId: '11111111-1111-4111-8111-111111111603',
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't-ambig',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      disposition: 'STALE',
    });

    // bestShotMaxSamples cap & handleTrackEnd during PENDING_RECOGNITION
    const recBlocked = h.stateService.get('cam_front', 't-blocked', now)!;
    recBlocked.bestShot = {
      imageBuffer: Buffer.from('shot'),
      qualityScore: 0.7,
      embedding: null,
      embeddingBase64: null,
      appearanceSignature: null,
      faceBoundingBox: null,
      personBox: null,
      capturedAt: now,
    };
    recBlocked.samplesCollected = 1;
    now += 200;
    await h.coordinator.handleTrackEvent({
      messageType: 'update',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111604', track_id: 't-blocked' }),
      after: { id: 't-blocked', camera: 'cam_front', frame_time: 402, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    recBlocked.state = 'PENDING_RECOGNITION';
    await h.coordinator.handleTrackEvent({
      messageType: 'end',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111604', track_id: 't-blocked' }),
      after: { id: 't-blocked', camera: 'cam_front', frame_time: 403, label: 'person', score: 0.9 },
      isCreated: false,
      camera,
    });
    expect(h.stateService.getMetrics().pendingSkips).toBeGreaterThanOrEqual(1);

    // sampleInputs LRU bound (> 5000 entries)
    for (let i = 0; i < 5002; i++) {
      await h.coordinator.handleTrackEvent({
        messageType: 'end',
        event: makeEvent({ id: `evt-lru-${i}`, status: 'RESOLVED' }),
        after: {
          id: `t-lru-${i}`,
          camera: 'cam_front',
          frame_time: 403,
          label: 'person',
          score: 0.9,
        },
        isCreated: false,
        camera,
      });
    }
    const sampleInputsMap = (h.coordinator as unknown as { sampleInputs: Map<string, unknown> })
      .sampleInputs;
    for (let i = 0; i < 5005; i++) {
      sampleInputsMap.set(`cam_front:k-${i}`, {});
    }
    h.getCroppedSnapshot.mockResolvedValueOnce(null);
    await h.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111699', track_id: 't-trim' }),
      after: { id: 't-trim', camera: 'cam_front', frame_time: 404, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    expect(sampleInputsMap.size).toBeLessThanOrEqual(5000);
    h.coordinator.onModuleDestroy();
  });

  it('covers continuation/spatial-reid guards and window timer reschedule while sampling', async () => {
    jest.useFakeTimers();
    try {
      const now = 500_000;
      jest.setSystemTime(now);
      const box = [100, 100, 220, 340];
      const liveObjects = [
        { id: 't-new', box, observedAt: now },
        { id: 'bystander', box: [400, 100, 500, 340], observedAt: now },
      ];
      const tracker = {
        getCanonicalTrackId: (_cam: string, id: string) =>
          id === 't-canon-match' || id === 't-ended-v1' ? 'canon-shared' : id,
        frames: { get: () => [{ frameTime: now, objects: liveObjects }] },
      } as unknown as FrigateDetectionTrackerService;
      const h = buildHarness(
        {
          FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'false',
          FACE_BEST_SHOT_WINDOW_MS: '500',
          FACE_REQUIRE_TIMESTAMPED_FRAME: 'false',
        },
        tracker,
      );
      const camera = makeCamera();

      // Invalid box & disabled spatialReid return null
      await expect(
        h.coordinator.resolveContinuationDedupKey(
          { id: 't-bad', camera: 'cam_front', frame_time: 500, label: 'person', score: 0.9 },
          camera,
        ),
      ).resolves.toBeNull();

      // Seed ended KNOWN track at collectionVersion 1
      const sig = await computeAppearanceSignature(Buffer.from('same-clothes'));
      const { record: endedRec } = h.stateService.getOrCreate(
        {
          cameraSlug: 'cam_front',
          trackId: 't-ended-v1',
          eventId: '11111111-1111-4111-8111-111111111605',
          cameraId: camera.id,
          ownerScopeId: camera.owner_user_id!,
          collectionVersion: 1,
          sourceSessionId: 's1',
          canonicalTrackId: 'canon-shared',
        },
        now,
      );
      h.stateService.markKnownFromLocalCache(endedRec, aliceId, 'Alice', 1, box, now);
      endedRec.endedAt = now;
      h.sessionCache.upsertKnown(
        { ownerScopeId: camera.owner_user_id!, cameraSlug: 'cam_front', collectionVersion: 1 },
        {
          knownFaceId: aliceId,
          personName: 'Alice',
          trackId: 't-ended-v1',
          appearanceSignature: sig,
          lastBox: box,
          endedAt: now,
        },
        now,
      );

      // Stale collectionVersion -> null
      h.setCollectionVersion(2);
      await expect(
        h.coordinator.resolveContinuationDedupKey(
          { id: 't-next', camera: 'cam_front', frame_time: 500, label: 'person', score: 0.9, box },
          camera,
        ),
      ).resolves.toBeNull();
      h.setCollectionVersion(1);

      // assessContinuationHead ambiguous face rejection
      const getTimestampedPersonContext = jest.fn(() => ({
        capturedAt: now,
        trackId: 't-next',
        cropRegion: { x: 0, y: 0, width: 1, height: 1 },
        persons: [
          { trackId: 't-next', boundingBox: { x: 0.05, y: 0.1, width: 0.3, height: 0.8 } },
          { trackId: 'other', boundingBox: { x: 0.5, y: 0.1, width: 0.3, height: 0.8 } },
        ],
      }));
      Object.assign(
        (h.coordinator as unknown as { frigateMedia: Record<string, unknown> }).frigateMedia,
        { getTimestampedPersonContext },
      );
      h.getTimestampedPersonCrop.mockResolvedValueOnce(Buffer.from('same-clothes'));
      h.assess.mockResolvedValueOnce(
        makeGateResult({ boundingBox: { x: 0.6, y: 0.2, width: 0.1, height: 0.2 } }),
      );
      await expect(
        h.coordinator.resolveContinuationDedupKey(
          { id: 't-next', camera: 'cam_front', frame_time: 500, label: 'person', score: 0.9, box },
          camera,
        ),
      ).resolves.toBeNull();

      // trySpatialAppearanceReid: !passed && faceCount > 0 rejected for non-matching canonical, accepted for matching canonical
      Object.assign(
        (h.coordinator as unknown as { frigateMedia: Record<string, unknown> }).frigateMedia,
        { getTimestampedPersonContext: undefined },
      );
      h.getTimestampedPersonCrop.mockResolvedValueOnce(Buffer.from('same-clothes'));
      h.assess.mockResolvedValueOnce(
        makeGateResult({
          passed: false,
          faceCount: 1,
          rejectionReason: 'FACE_TOO_SMALL',
          embeddingBase64: null,
          embeddingDim: null,
        }),
      );
      await h.coordinator.handleTrackEvent({
        messageType: 'new',
        event: makeEvent({ id: '11111111-1111-4111-8111-111111111611', track_id: 't-no-canon' }),
        after: {
          id: 't-no-canon',
          camera: 'cam_front',
          frame_time: 500,
          label: 'person',
          score: 0.9,
          box,
        },
        isCreated: true,
        camera,
      });
      expect(h.stateService.getMetrics().spatialReidHits).toBe(0);

      // Active absent track with NO_FACE_DETECTED but bystander in live frame -> rejected by isSinglePersonInLiveFrame
      endedRec.endedAt = null;
      h.sessionCache.upsertKnown(
        { ownerScopeId: camera.owner_user_id!, cameraSlug: 'cam_front', collectionVersion: 1 },
        {
          knownFaceId: aliceId,
          personName: 'Alice',
          trackId: 't-ended-v1',
          appearanceSignature: sig,
          lastBox: box,
          endedAt: null,
        },
        now,
      );
      h.getTimestampedPersonCrop.mockResolvedValueOnce(Buffer.from('same-clothes'));
      h.assess.mockResolvedValueOnce(
        makeGateResult({
          passed: false,
          faceCount: 0,
          rejectionReason: 'NO_FACE_DETECTED',
          embeddingBase64: null,
          embeddingDim: null,
        }),
      );
      await h.coordinator.handleTrackEvent({
        messageType: 'new',
        event: makeEvent({ id: '11111111-1111-4111-8111-111111111612', track_id: 't-byst' }),
        after: {
          id: 't-byst',
          camera: 'cam_front',
          frame_time: 500,
          label: 'person',
          score: 0.9,
          box,
        },
        isCreated: true,
        camera,
      });
      expect(h.stateService.getMetrics().spatialReidHits).toBe(0);

      // Window timer reschedules when samplingTracks has record.key at timer deadline
      h.getTimestampedPersonCrop.mockResolvedValueOnce(Buffer.from('timer-crop'));
      h.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.65 }));
      await h.coordinator.handleTrackEvent({
        messageType: 'new',
        event: makeEvent({ id: '11111111-1111-4111-8111-111111111613', track_id: 't-timer' }),
        after: { id: 't-timer', camera: 'cam_front', frame_time: 500, label: 'person', score: 0.9 },
        isCreated: true,
        camera,
      });
      const samplingTracks = (h.coordinator as unknown as { samplingTracks: Set<string> })
        .samplingTracks;
      samplingTracks.add('cam_front:t-timer');
      await jest.advanceTimersByTimeAsync(500);
      expect(h.enqueueFaceJob).not.toHaveBeenCalled();
      samplingTracks.delete('cam_front:t-timer');
      await jest.advanceTimersByTimeAsync(60);
      expect(h.enqueueFaceJob).toHaveBeenCalledTimes(1);

      h.coordinator.onModuleDestroy();
    } finally {
      jest.useRealTimers();
    }
  });

  it('covers BullMQ/SQS dispatch, revertFailedDispatch, legacy SQS, and DB/repository error fallbacks', async () => {
    let now = 600_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    const camera = makeCamera();

    const bullH = buildHarness({
      FACE_JOB_TRANSPORT: 'bullmq',
      FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'true',
      FACE_BEST_SHOT_EARLY_DISPATCH_SCORE: '0.8',
      FACE_REQUIRE_TIMESTAMPED_FRAME: 'false',
    });
    bullH.getCroppedSnapshot.mockResolvedValue(Buffer.from('bull-crop'));
    bullH.assess.mockResolvedValue(makeGateResult({ qualityScore: 0.95 }));
    await bullH.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111606', track_id: 't-bull' }),
      after: {
        id: 't-bull',
        camera: 'cam_front',
        frame_time: 600,
        start_time: 600,
        label: 'person',
        score: 0.9,
      },
      isCreated: true,
      camera,
    });
    expect(bullH.faceQueueAdd).toHaveBeenCalledTimes(1);

    // BullMQ add throws -> revertFailedDispatch -> UNDETERMINED
    bullH.faceQueueAdd.mockRejectedValueOnce(new Error('redis down'));
    await bullH.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111607', track_id: 't-bull-fail' }),
      after: {
        id: 't-bull-fail',
        camera: 'cam_front',
        frame_time: 600,
        label: 'person',
        score: 0.9,
      },
      isCreated: true,
      camera,
    });
    expect(bullH.stateService.get('cam_front', 't-bull-fail', now)?.state).toBe('UNDETERMINED');

    // Non-improving UNDETERMINED candidate is ignored
    bullH.assess.mockResolvedValueOnce(makeGateResult({ qualityScore: 0.7 }));
    now += 5_000;
    await bullH.coordinator.handleTrackEvent({
      messageType: 'update',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111607', track_id: 't-bull-fail' }),
      after: {
        id: 't-bull-fail',
        camera: 'cam_front',
        frame_time: 605,
        label: 'person',
        score: 0.9,
      },
      isCreated: false,
      camera,
    });
    expect(bullH.faceQueueAdd).toHaveBeenCalledTimes(2);

    // submitLocalCacheHit catches submit error gracefully
    bullH.submitAiResult.mockRejectedValueOnce(new Error('ai-results down'));
    bullH.sessionCache.upsertKnown(
      { ownerScopeId: camera.owner_user_id!, cameraSlug: 'cam_front', collectionVersion: 1 },
      {
        knownFaceId: aliceId,
        personName: 'Alice',
        trackId: 't-ended-ok',
        embedding: new Float32Array([1, 0, 0, 0]),
        endedAt: now - 1000,
      },
      now,
    );
    await bullH.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111608', track_id: 't-cache-err' }),
      after: {
        id: 't-cache-err',
        camera: 'cam_front',
        frame_time: 606,
        label: 'person',
        score: 0.9,
      },
      isCreated: true,
      camera,
    });
    expect(bullH.submitAiResult).toHaveBeenCalledTimes(1);

    // Legacy SQS dispatch & non-person skip
    const legacySqs = buildHarness({
      FACE_TRACK_OPTIMIZATION_ENABLED: 'false',
      FACE_JOB_TRANSPORT: 'sqs',
    });
    await legacySqs.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ event_type: 'FIRE_SMOKE_DETECTED' }),
      after: {
        id: 't-leg-fire',
        camera: 'cam_front',
        frame_time: 610,
        label: 'person',
        score: 0.9,
      },
      isCreated: true,
      camera,
    });
    await legacySqs.coordinator.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({ id: '11111111-1111-4111-8111-111111111609', track_id: 't-leg-sqs' }),
      after: { id: 't-leg-sqs', camera: 'cam_front', frame_time: 610, label: 'person', score: 0.9 },
      isCreated: true,
      camera,
    });
    expect(legacySqs.enqueueFaceJob).toHaveBeenCalledWith(
      expect.objectContaining({ trackId: 't-leg-sqs', revision: 1 }),
    );

    // Missing optional dependencies & DB/repo query errors fall back safely
    const minimalCoord = new FaceRecognitionCoordinatorService(
      new ConfigService({
        FACE_JOB_TRANSPORT: 'sqs',
        FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'true',
        FACE_BEST_SHOT_EARLY_DISPATCH_SCORE: '0.5',
        FACE_REQUIRE_TIMESTAMPED_FRAME: 'false',
      }),
      new TrackIdentityStateService(),
      new FaceSessionCacheService(),
      {
        assess: jest.fn().mockResolvedValue(makeGateResult({ qualityScore: 0.9 })),
      } as unknown as FaceQualityGateClient,
      {
        getCroppedSnapshot: jest.fn().mockResolvedValue(Buffer.from('c')),
        getTimestampedPersonCrop: jest.fn().mockResolvedValue(null),
      } as unknown as FrigateMediaAdapter,
      { submit: jest.fn() } as unknown as AiResultsService,
      {
        getSyncedFaceCollectionVersion: jest.fn().mockRejectedValue(new Error('repo err')),
      } as unknown as EventsRepository,
      {
        query: jest.fn().mockRejectedValue(new Error('db err')),
      } as unknown as DatabaseService,
    );
    await minimalCoord.handleTrackEvent({
      messageType: 'new',
      event: makeEvent({
        id: '11111111-1111-4111-8111-111111111610',
        track_id: 't-no-queue',
        camera_id: null,
      }),
      after: {
        id: 't-no-queue',
        camera: 'cam_front',
        frame_time: 615,
        label: 'person',
        score: 0.9,
      },
      isCreated: true,
      camera: makeCamera({ id: undefined as unknown as string }),
    });
    await minimalCoord.onRecognitionResult({
      eventId: '11111111-1111-4111-8111-111111111610',
      cameraSlug: 'cam_front',
      ownerScopeId: camera.owner_user_id!,
      trackId: 't-no-queue',
      collectionVersion: 1,
      revision: 1,
      personStatus: 'KNOWN',
      matchedKnownFaceId: aliceId,
      disposition: 'ACCEPTED',
    });

    bullH.coordinator.onModuleDestroy();
    legacySqs.coordinator.onModuleDestroy();
    minimalCoord.onModuleDestroy();
  });
});
