import { ConfigService } from '@nestjs/config';
import type { CamerasRepository } from '../../../src/cameras/cameras.repository';
import type { FallIncidentCoordinator } from '../../../src/fall-detection/coordinator/fall-incident.coordinator';
import { PoseFrameConsumer } from '../../../src/fall-detection/consumer/pose-frame.consumer';
import type { PoseFrameHeaderDto } from '../../../src/fall-detection/dto/pose-frame.dto';

describe('PoseFrameConsumer', () => {
  let consumer: PoseFrameConsumer;
  let mockConfigService: jest.Mocked<ConfigService>;
  let mockCamerasRepository: jest.Mocked<CamerasRepository>;
  let mockCoordinator: jest.Mocked<FallIncidentCoordinator>;

  beforeEach(() => {
    mockConfigService = {
      get: jest.fn().mockImplementation((key: string, defaultVal: unknown) => {
        if (key === 'M2A_ENABLED') return 'true';
        if (key === 'POSE_MAX_STALE_FRAME_SECONDS') return 1.0;
        return defaultVal;
      }),
    } as unknown as jest.Mocked<ConfigService>;

    mockCamerasRepository = {
      findBySlug: jest.fn(),
    } as unknown as jest.Mocked<CamerasRepository>;

    mockCoordinator = {
      processFrame: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<FallIncidentCoordinator>;

    consumer = new PoseFrameConsumer(mockConfigService, mockCamerasRepository, mockCoordinator);
  });

  const packEnvelope = (header: PoseFrameHeaderDto, imageBytes: Buffer): Buffer => {
    const headerStr = JSON.stringify(header);
    const headerBuf = Buffer.from(headerStr, 'utf8');
    const envelope = Buffer.alloc(4 + headerBuf.length + imageBytes.length);
    envelope.writeUInt32BE(headerBuf.length, 0);
    headerBuf.copy(envelope, 4);
    imageBytes.copy(envelope, 4 + headerBuf.length);
    return envelope;
  };

  const createValidHeader = (timestampOffset = 0): PoseFrameHeaderDto => ({
    schemaVersion: 1,
    sourceSessionId: 'sess-1',
    frameId: 'frame-1',
    cameraSlug: 'cam-livingroom',
    frameTimestamp: Date.now() / 1000 + timestampOffset,
    frameWidth: 1280,
    frameHeight: 720,
    persons: [
      {
        trackId: 'track-1',
        boundingBox: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
        observedAt: Date.now() / 1000,
      },
    ],
  });

  it('routes fresh valid frame to coordinator when camera is enabled', async () => {
    // Arrange
    const header = createValidHeader(0);
    const fakeImage = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const envelope = packEnvelope(header, fakeImage);

    mockCamerasRepository.findBySlug.mockResolvedValue({
      id: 'cam-uuid-1',
      is_enabled: true,
    } as never);

    // Act
    await consumer.handlePoseFrame(envelope);

    // Assert
    expect(mockCamerasRepository.findBySlug).toHaveBeenCalledWith('cam-livingroom');
    expect(mockCoordinator.processFrame).toHaveBeenCalledWith(
      expect.objectContaining({
        cameraId: 'cam-uuid-1',
        cameraSlug: 'cam-livingroom',
        sourceSessionId: 'sess-1',
        frameId: 'frame-1',
      }),
    );
  });

  it('discards stale frames where age exceeds maxStaleFrameSeconds', async () => {
    // Arrange: frame timestamp from 5 seconds ago
    const header = createValidHeader(-5.0);
    const fakeImage = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const envelope = packEnvelope(header, fakeImage);

    // Act
    await consumer.handlePoseFrame(envelope);

    // Assert
    expect(mockCamerasRepository.findBySlug).not.toHaveBeenCalled();
    expect(mockCoordinator.processFrame).not.toHaveBeenCalled();
  });

  it('does nothing when M2A_ENABLED is false', async () => {
    // Arrange
    mockConfigService.get.mockImplementation((key: string, defaultVal: unknown) => {
      if (key === 'M2A_ENABLED') return 'false';
      return defaultVal;
    });
    const disabledConsumer = new PoseFrameConsumer(
      mockConfigService,
      mockCamerasRepository,
      mockCoordinator,
    );
    const envelope = packEnvelope(createValidHeader(), Buffer.from([]));

    // Act
    await disabledConsumer.handlePoseFrame(envelope);

    // Assert
    expect(mockCamerasRepository.findBySlug).not.toHaveBeenCalled();
  });

  it('does nothing when camera is disabled or not found', async () => {
    // Arrange
    const envelope = packEnvelope(createValidHeader(), Buffer.from([]));
    mockCamerasRepository.findBySlug.mockResolvedValue({
      id: 'cam-uuid-1',
      is_enabled: false,
    } as never);

    // Act
    await consumer.handlePoseFrame(envelope);

    // Assert
    expect(mockCoordinator.processFrame).not.toHaveBeenCalled();
  });

  it('serializes per-camera processing and drops oldest queued frame when overloaded', async () => {
    mockCamerasRepository.findBySlug.mockResolvedValue({
      id: 'cam-uuid-1',
      is_enabled: true,
    } as never);

    let releaseFirst!: () => void;
    const processedFrames: string[] = [];
    mockCoordinator.processFrame.mockImplementation(async (ctx) => {
      processedFrames.push(ctx.frameId);
      if (ctx.frameId === 'f-1') {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    });

    const p1 = consumer.handlePoseFrame(
      packEnvelope(
        { ...createValidHeader(0), frameId: 'f-1' },
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      ),
    );
    // Allow camera lookup to finish so f-1 starts running
    await Promise.resolve();
    await Promise.resolve();

    const p2 = consumer.handlePoseFrame(
      packEnvelope(
        { ...createValidHeader(0), frameId: 'f-2' },
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      ),
    );
    const p3 = consumer.handlePoseFrame(
      packEnvelope(
        { ...createValidHeader(0), frameId: 'f-3' },
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      ),
    );
    const p4 = consumer.handlePoseFrame(
      packEnvelope(
        { ...createValidHeader(0), frameId: 'f-4' },
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      ),
    );

    // Wait for enqueueing (async findBySlug) before releasing f-1
    await new Promise((r) => setTimeout(r, 10));
    expect(processedFrames).toEqual(['f-1']);

    releaseFirst();
    await Promise.all([p1, p2, p3, p4]);

    // Queue size per camera = 2 -> f-2 dropped, only f-3 and f-4 run sequentially after f-1
    expect(processedFrames).toEqual(['f-1', 'f-3', 'f-4']);
  });

  it('drops queued frame if it becomes stale while waiting for its turn', async () => {
    mockCamerasRepository.findBySlug.mockResolvedValue({
      id: 'cam-uuid-1',
      is_enabled: true,
    } as never);

    let releaseFirst!: () => void;
    const processedFrames: string[] = [];
    mockCoordinator.processFrame.mockImplementation(async (ctx) => {
      processedFrames.push(ctx.frameId);
      if (ctx.frameId === 'f-1') {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    });

    const p1 = consumer.handlePoseFrame(
      packEnvelope(
        { ...createValidHeader(0), frameId: 'f-1' },
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      ),
    );
    await new Promise((r) => setTimeout(r, 5));

    // Nearly stale at enqueue (-0.98s), becomes stale (> 1.0s) after waiting 40ms
    const p2 = consumer.handlePoseFrame(
      packEnvelope(
        { ...createValidHeader(-0.98), frameId: 'f-stale-queued' },
        Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      ),
    );
    await new Promise((r) => setTimeout(r, 40));

    releaseFirst();
    await Promise.all([p1, p2]);

    expect(processedFrames).toEqual(['f-1']);
  });

  it('caps concurrent camera processing at POSE_MAX_CONCURRENT_CAMERAS', async () => {
    mockCamerasRepository.findBySlug.mockImplementation(
      async (slug: string) => ({ id: `uuid-${slug}`, is_enabled: true }) as never,
    );

    const active: string[] = [];
    let peakConcurrent = 0;
    const releases: Record<string, () => void> = {};

    mockCoordinator.processFrame.mockImplementation(async (ctx) => {
      active.push(ctx.cameraSlug);
      peakConcurrent = Math.max(peakConcurrent, active.length);
      await new Promise<void>((resolve) => {
        releases[ctx.cameraSlug] = resolve;
      });
      active.splice(active.indexOf(ctx.cameraSlug), 1);
    });

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const p1 = consumer.handlePoseFrame(
      packEnvelope({ ...createValidHeader(0), cameraSlug: 'cam-1', frameId: 'f-1' }, fakeJpeg),
    );
    const p2 = consumer.handlePoseFrame(
      packEnvelope({ ...createValidHeader(0), cameraSlug: 'cam-2', frameId: 'f-2' }, fakeJpeg),
    );
    const p3 = consumer.handlePoseFrame(
      packEnvelope({ ...createValidHeader(0), cameraSlug: 'cam-3', frameId: 'f-3' }, fakeJpeg),
    );

    await new Promise((r) => setTimeout(r, 15));
    expect(peakConcurrent).toBe(2);
    expect(releases['cam-1']).toBeDefined();
    expect(releases['cam-2']).toBeDefined();
    expect(releases['cam-3']).toBeUndefined();

    releases['cam-1']();
    await new Promise((r) => setTimeout(r, 15));
    expect(releases['cam-3']).toBeDefined();

    releases['cam-2']();
    releases['cam-3']();
    await Promise.all([p1, p2, p3]);
  });

  it('resolves queued frames and stops pumping on onModuleDestroy', async () => {
    mockCamerasRepository.findBySlug.mockResolvedValue({
      id: 'cam-uuid-1',
      is_enabled: true,
    } as never);

    let releaseFirst!: () => void;
    const processedFrames: string[] = [];
    mockCoordinator.processFrame.mockImplementation(async (ctx) => {
      processedFrames.push(ctx.frameId);
      if (ctx.frameId === 'f-1') {
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
    });

    const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const p1 = consumer.handlePoseFrame(
      packEnvelope({ ...createValidHeader(0), frameId: 'f-1' }, fakeJpeg),
    );
    await Promise.resolve();
    await Promise.resolve();

    const p2 = consumer.handlePoseFrame(
      packEnvelope({ ...createValidHeader(0), frameId: 'f-2' }, fakeJpeg),
    );
    await new Promise((r) => setTimeout(r, 10));

    consumer.onModuleDestroy();
    await p2;
    releaseFirst();
    await p1;

    expect(processedFrames).toEqual(['f-1']);
  });

  it('logs coordinator errors without rejecting handlePoseFrame', async () => {
    mockCamerasRepository.findBySlug.mockResolvedValue({
      id: 'cam-uuid-1',
      is_enabled: true,
    } as never);
    mockCoordinator.processFrame.mockRejectedValueOnce(new Error('coordinator boom'));

    await expect(
      consumer.handlePoseFrame(
        packEnvelope(createValidHeader(0), Buffer.from([0xff, 0xd8, 0xff, 0xe0])),
      ),
    ).resolves.toBeUndefined();
  });
});
