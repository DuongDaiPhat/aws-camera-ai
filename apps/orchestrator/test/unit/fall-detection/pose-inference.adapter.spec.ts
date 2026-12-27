import { ConfigService } from '@nestjs/config';
import {
  PoseInferenceAdapter,
  EvaluateFallRequest,
} from '../../../src/fall-detection/adapter/pose-inference.adapter';

describe('PoseInferenceAdapter', () => {
  let adapter: PoseInferenceAdapter;
  let mockConfigService: jest.Mocked<ConfigService>;
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockConfigService = {
      get: jest.fn().mockImplementation((key: string, defaultVal: unknown) => {
        if (key === 'AI_SERVICE_URL') return 'http://ai-service:8000';
        if (key === 'AI_INTERNAL_TOKEN') return 'secret-token';
        if (key === 'POSE_REQUEST_TIMEOUT_MS') return 2000;
        return defaultVal;
      }),
    } as unknown as jest.Mocked<ConfigService>;

    adapter = new PoseInferenceAdapter(mockConfigService);
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  const createRequest = (): EvaluateFallRequest => ({
    imageBytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    trackId: 'track-1',
    cameraSlug: 'cam-livingroom',
    frameTimestamp: '2026-10-11T10:00:00.000Z',
    frameId: 'frame-1',
    sourceSessionId: 'sess-1',
    personBoundingBox: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
    inRestArea: false,
  });

  it('sends multipart request with token header and returns fall response', async () => {
    // Arrange
    const mockFallResponse = {
      trackId: 'track-1',
      state: 'MONITORING',
      cameraSlug: 'cam-livingroom',
      sourceSessionId: 'sess-1',
      frameId: 'frame-1',
      observedAt: '2026-10-11T10:00:00.000Z',
      poseAvailable: true,
      reason: 'UPRIGHT_POSE',
      episodeId: null,
      immobileSeconds: 0,
      thresholdSeconds: 3,
      modelVersion: 'mediapipe-pose-v1',
      processedAt: '2026-10-11T10:00:00.100Z',
      error: null,
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue(mockFallResponse),
    } as unknown as Response);

    // Act
    const result = await adapter.evaluateFall(createRequest());

    // Assert
    expect(result).toEqual(mockFallResponse);
    expect(global.fetch).toHaveBeenCalledWith(
      'http://ai-service:8000/pose/fall',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          'X-Internal-Token': 'secret-token',
        }),
      }),
    );
  });

  it('returns null when AI Service returns HTTP error code', async () => {
    // Arrange
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: jest.fn().mockResolvedValue('Internal Server Error'),
    } as unknown as Response);

    // Act
    const result = await adapter.evaluateFall(createRequest());

    // Assert
    expect(result).toBeNull();
  });

  it('returns null and logs warning on network or timeout error', async () => {
    // Arrange
    global.fetch = jest.fn().mockRejectedValue(new Error('Network connection refused'));

    // Act
    const result = await adapter.evaluateFall(createRequest());

    // Assert
    expect(result).toBeNull();
  });

  it('accepts CONFIRMED axial fall with torsoAngleDeg between 30 and 59 degrees', async () => {
    const axialConfirmed = {
      trackId: 'track-1',
      state: 'CONFIRMED',
      cameraSlug: 'cam-livingroom',
      sourceSessionId: 'sess-1',
      frameId: 'frame-1',
      observedAt: '2026-10-11T10:00:00.000Z',
      poseAvailable: true,
      reason: 'IMMOBILE_CONFIRMED',
      episodeId: '22222222-2222-4222-8222-222222222222',
      candidateStartedAt: '2026-10-11T09:59:56.000Z',
      confirmedAt: '2026-10-11T10:00:00.000Z',
      immobileSeconds: 3.2,
      thresholdSeconds: 3,
      torsoAngleDeg: 45,
      confidence: 1,
      modelVersion: 'pose-landmarker-lite-v1',
      processedAt: '2026-10-11T10:00:00.100Z',
      error: null,
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue(axialConfirmed),
    } as unknown as Response);

    const result = await adapter.evaluateFall(createRequest());
    expect(result).toEqual(axialConfirmed);
  });

  it('rejects CONFIRMED fall when torsoAngleDeg reaches recovery threshold (>= 60)', async () => {
    const recoveredAngle = {
      trackId: 'track-1',
      state: 'CONFIRMED',
      cameraSlug: 'cam-livingroom',
      sourceSessionId: 'sess-1',
      frameId: 'frame-1',
      observedAt: '2026-10-11T10:00:00.000Z',
      poseAvailable: true,
      reason: 'IMMOBILE_CONFIRMED',
      episodeId: '22222222-2222-4222-8222-222222222222',
      candidateStartedAt: '2026-10-11T09:59:56.000Z',
      confirmedAt: '2026-10-11T10:00:00.000Z',
      immobileSeconds: 3.2,
      thresholdSeconds: 3,
      torsoAngleDeg: 60,
      confidence: 1,
      modelVersion: 'pose-landmarker-lite-v1',
      processedAt: '2026-10-11T10:00:00.100Z',
      error: null,
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue(recoveredAngle),
    } as unknown as Response);

    const result = await adapter.evaluateFall(createRequest());
    expect(result).toBeNull();
  });

  it('accepts CONFIRMED narrow-crop axial fall when torsoAngleDeg >= 60 and centerDropRatio >= 0.20', async () => {
    const axialNarrowCrop = {
      trackId: 'track-1',
      state: 'CONFIRMED',
      cameraSlug: 'cam-livingroom',
      sourceSessionId: 'sess-1',
      frameId: 'frame-1',
      observedAt: '2026-10-11T10:00:00.000Z',
      poseAvailable: true,
      reason: 'IMMOBILE_CONFIRMED',
      episodeId: '22222222-2222-4222-8222-222222222222',
      candidateStartedAt: '2026-10-11T09:59:56.000Z',
      confirmedAt: '2026-10-11T10:00:00.000Z',
      immobileSeconds: 3.2,
      thresholdSeconds: 3,
      torsoAngleDeg: 62.24,
      centerDropRatio: 0.4348,
      confidence: 1,
      modelVersion: 'pose-landmarker-lite-v1',
      processedAt: '2026-10-11T10:00:00.100Z',
      error: null,
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue(axialNarrowCrop),
    } as unknown as Response);

    const result = await adapter.evaluateFall(createRequest());
    expect(result).toEqual(axialNarrowCrop);
  });

  it('accepts CONFIRMED fall at exact centerDropRatio === 0.20 boundary when torsoAngleDeg >= 60', async () => {
    const boundaryDrop = {
      trackId: 'track-1',
      state: 'CONFIRMED',
      cameraSlug: 'cam-livingroom',
      sourceSessionId: 'sess-1',
      frameId: 'frame-1',
      observedAt: '2026-10-11T10:00:00.000Z',
      poseAvailable: true,
      reason: 'IMMOBILE_CONFIRMED',
      episodeId: '22222222-2222-4222-8222-222222222222',
      candidateStartedAt: '2026-10-11T09:59:56.000Z',
      confirmedAt: '2026-10-11T10:00:00.000Z',
      immobileSeconds: 3.2,
      thresholdSeconds: 3,
      torsoAngleDeg: 62.24,
      centerDropRatio: 0.2,
      confidence: 1,
      modelVersion: 'pose-landmarker-lite-v1',
      processedAt: '2026-10-11T10:00:00.100Z',
      error: null,
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue(boundaryDrop),
    } as unknown as Response);

    const result = await adapter.evaluateFall(createRequest());
    expect(result).toEqual(boundaryDrop);
  });

  it.each([
    ['below threshold (0.10)', { centerDropRatio: 0.1 }],
    ['null centerDropRatio', { centerDropRatio: null }],
    ['missing centerDropRatio', {}],
  ])('rejects CONFIRMED fall when torsoAngleDeg is 62.24 with %s', async (_label, dropPatch) => {
    const recoveredOrIncomplete = {
      trackId: 'track-1',
      state: 'CONFIRMED',
      cameraSlug: 'cam-livingroom',
      sourceSessionId: 'sess-1',
      frameId: 'frame-1',
      observedAt: '2026-10-11T10:00:00.000Z',
      poseAvailable: true,
      reason: 'IMMOBILE_CONFIRMED',
      episodeId: '22222222-2222-4222-8222-222222222222',
      candidateStartedAt: '2026-10-11T09:59:56.000Z',
      confirmedAt: '2026-10-11T10:00:00.000Z',
      immobileSeconds: 3.2,
      thresholdSeconds: 3,
      torsoAngleDeg: 62.24,
      confidence: 1,
      modelVersion: 'pose-landmarker-lite-v1',
      processedAt: '2026-10-11T10:00:00.100Z',
      error: null,
      ...dropPatch,
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue(recoveredOrIncomplete),
    } as unknown as Response);

    const result = await adapter.evaluateFall(createRequest());
    expect(result).toBeNull();
  });

  it('respects configured FALL_CENTER_DROP_RATIO and falls back to 0.20 on invalid values', async () => {
    const strictConfig = {
      get: jest.fn().mockImplementation((key: string, defaultVal: unknown) => {
        if (key === 'FALL_CENTER_DROP_RATIO') return '0.35';
        return defaultVal;
      }),
    } as unknown as jest.Mocked<ConfigService>;
    const strictAdapter = new PoseInferenceAdapter(strictConfig);

    const payload = {
      trackId: 'track-1',
      state: 'CONFIRMED',
      cameraSlug: 'cam-livingroom',
      sourceSessionId: 'sess-1',
      frameId: 'frame-1',
      observedAt: '2026-10-11T10:00:00.000Z',
      poseAvailable: true,
      reason: 'IMMOBILE_CONFIRMED',
      episodeId: '22222222-2222-4222-8222-222222222222',
      candidateStartedAt: '2026-10-11T09:59:56.000Z',
      confirmedAt: '2026-10-11T10:00:00.000Z',
      immobileSeconds: 3.2,
      thresholdSeconds: 3,
      torsoAngleDeg: 62.24,
      centerDropRatio: 0.3,
      confidence: 1,
      modelVersion: 'pose-landmarker-lite-v1',
      processedAt: '2026-10-11T10:00:00.100Z',
      error: null,
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: jest.fn().mockResolvedValue(payload),
    } as unknown as Response);

    expect(await strictAdapter.evaluateFall(createRequest())).toBeNull();

    const invalidConfig = {
      get: jest.fn().mockImplementation((key: string, defaultVal: unknown) => {
        if (key === 'FALL_CENTER_DROP_RATIO') return '0';
        return defaultVal;
      }),
    } as unknown as jest.Mocked<ConfigService>;
    const fallbackAdapter = new PoseInferenceAdapter(invalidConfig);

    expect(await fallbackAdapter.evaluateFall(createRequest())).toEqual(payload);
  });

  it('logs warning and returns null on TimeoutError abort', async () => {
    const timeoutErr = Object.assign(new Error('Request timed out'), { name: 'TimeoutError' });
    global.fetch = jest.fn().mockRejectedValue(timeoutErr);

    const result = await adapter.evaluateFall(createRequest());
    expect(result).toBeNull();
  });
});
