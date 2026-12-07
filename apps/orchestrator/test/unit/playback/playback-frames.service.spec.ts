import { ConfigService } from '@nestjs/config';
import { PlaybackFramesService } from '../../../src/playback/playback-frames.service';
import { PlaybackFramesRepository } from '../../../src/playback/playback-frames.repository';
describe('Background historical geometry writer', () => {
  const now = 1794900000000;
  const repository = { cameras: jest.fn(), insert: jest.fn(), prune: jest.fn() };
  let service: PlaybackFramesService;
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(now);
    jest.clearAllMocks();
    repository.cameras.mockResolvedValue([
      { id: 'camera', slug: 'cam_test', width: 1280, height: 720 },
    ]);
    repository.insert.mockResolvedValue(undefined);
    repository.prune.mockResolvedValue(undefined);
    service = new PlaybackFramesService(
      repository as unknown as PlaybackFramesRepository,
      new ConfigService(),
    );
    service.onModuleInit();
  });
  afterEach(() => {
    service.onModuleDestroy();
    jest.useRealTimers();
  });
  const payload = (objects: unknown[]) => ({
    camera: 'cam_test',
    frameTime: Date.now() / 1000,
    objects,
  });
  it('archives a normalized person sample without doing DB work in the MQTT callback', async () => {
    service.enqueue(
      payload([{ label: 'person', score: 0.9, box: [128, 72, 640, 432], observedAt: now / 1000 }]),
    );
    expect(repository.insert).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(500);
    expect(repository.insert).toHaveBeenCalledWith('camera', now, [
      { label: 'person', x: 0.1, y: 0.1, width: 0.4, height: 0.5, confidence: 0.9 },
    ]);
  });
  it('keeps an analyzed empty frame distinguishable from missing metadata', async () => {
    service.enqueue(payload([]));
    await jest.advanceTimersByTimeAsync(500);
    expect(repository.insert).toHaveBeenCalledWith('camera', now, []);
  });
  it('does not record corrupt geometry as a negative person detection', async () => {
    service.enqueue(
      payload([{ label: 'person', score: 0.9, box: [0, 0, 5000, 5000], observedAt: now / 1000 }]),
    );
    await jest.advanceTimersByTimeAsync(500);
    expect(repository.insert).not.toHaveBeenCalled();
  });

  it('rate-limits samples, respects max camera queue cap, skips unknown slugs, and skips overlapping flush', async () => {
    const localRepo = {
      cameras: jest.fn(),
      insert: jest.fn().mockResolvedValue(undefined),
      prune: jest.fn().mockResolvedValue(undefined),
    };
    const capped = new PlaybackFramesService(
      localRepo as unknown as PlaybackFramesRepository,
      {
        get: (key: string, fallback: number) => (key === 'PLAYBACK_MAX_CAMERAS' ? 1 : fallback),
      } as unknown as ConfigService,
    );
    capped.onModuleDestroy(); // safe before init

    let releaseCameras!: (
      rows: Array<{ id: string; slug: string; width: number; height: number }>,
    ) => void;
    localRepo.cameras.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCameras = resolve;
        }),
    );

    capped.onModuleInit();
    capped.enqueue('not-a-frame');
    capped.enqueue({ camera: 'cam_test', frameTime: now / 1000, objects: [] });
    // Second distinct slug blocked by cap=1, same slug allowed
    capped.enqueue({ camera: 'cam_other', frameTime: now / 1000, objects: [] });
    capped.enqueue(payload([]));

    // Trigger first flush (stuck awaiting cameras) and overlapping second flush (hits busy guard)
    await jest.advanceTimersByTimeAsync(500);
    await jest.advanceTimersByTimeAsync(500);
    expect(localRepo.cameras).toHaveBeenCalledTimes(1);

    releaseCameras([{ id: 'camera', slug: 'cam_test', width: 1280, height: 720 }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(localRepo.prune).toHaveBeenCalledTimes(1);
    expect(localRepo.insert).toHaveBeenCalledTimes(1);

    // Rate-limit within sampleMs (< 500ms after last=now)
    jest.setSystemTime(now + 100);
    capped.enqueue({ camera: 'cam_test', frameTime: (now + 100) / 1000, objects: [] });
    await jest.advanceTimersByTimeAsync(500);
    expect(localRepo.insert).toHaveBeenCalledTimes(1);

    // Warm cache reuse after sampleMs without re-pruning or re-querying cameras; unknown slug ignored
    jest.setSystemTime(now + 1500);
    capped.enqueue({ camera: 'unknown_cam', frameTime: (now + 1500) / 1000, objects: [] });
    await jest.advanceTimersByTimeAsync(500);
    expect(localRepo.cameras).toHaveBeenCalledTimes(1);
    expect(localRepo.prune).toHaveBeenCalledTimes(1);
    expect(localRepo.insert).toHaveBeenCalledTimes(1);

    // Error and non-Error throws in flush are caught safely
    localRepo.insert.mockRejectedValueOnce(new Error('insert failed'));
    jest.setSystemTime(now + 3000);
    capped.enqueue({ camera: 'cam_test', frameTime: (now + 3000) / 1000, objects: [] });
    await jest.advanceTimersByTimeAsync(500);

    localRepo.insert.mockRejectedValueOnce('raw-failure');
    jest.setSystemTime(now + 4000);
    capped.enqueue({ camera: 'cam_test', frameTime: (now + 4000) / 1000, objects: [] });
    await jest.advanceTimersByTimeAsync(500);

    capped.onModuleDestroy();
  });
});
