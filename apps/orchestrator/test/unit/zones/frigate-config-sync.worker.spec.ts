import type { ConfigService } from '@nestjs/config';
import type { FrigateSyncService } from '../../../src/frigate/frigate-sync.service';
import { FrigateConfigSyncWorker } from '../../../src/zones/frigate-config-sync.worker';
import type { FrigateSyncJobRecord, ZonesRepository } from '../../../src/zones/zones.repository';

describe('FrigateConfigSyncWorker', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function makeWorker() {
    const configService = {
      get: jest.fn((key: string, fallback: number) => {
        if (key === 'FRIGATE_SYNC_POLL_MS') return 5000;
        if (key === 'FRIGATE_SYNC_MAX_ATTEMPTS') return 5;
        if (key === 'FRIGATE_SYNC_RETRY_BASE_SECONDS') return 5;
        return fallback;
      }),
    };
    const zonesRepository = {
      claimNextSyncJob: jest.fn().mockResolvedValue(null),
      completeSyncJob: jest.fn().mockResolvedValue(undefined),
      failSyncJob: jest.fn().mockResolvedValue(undefined),
    };
    const frigateSyncService = {
      syncCamera: jest.fn().mockResolvedValue({ success: true }),
    };

    const worker = new FrigateConfigSyncWorker(
      configService as unknown as ConfigService,
      zonesRepository as unknown as ZonesRepository,
      frigateSyncService as unknown as FrigateSyncService,
    );
    return { worker, zonesRepository, frigateSyncService };
  }

  it('initializes timer, skips overlapping drains while running, and cleans up on destroy', async () => {
    const { worker, zonesRepository } = makeWorker();

    // Calling destroy before init safely handles null timer
    worker.onModuleDestroy();

    let releaseFirstJob!: (job: FrigateSyncJobRecord | null) => void;
    zonesRepository.claimNextSyncJob.mockImplementationOnce(
      () =>
        new Promise<FrigateSyncJobRecord | null>((resolve) => {
          releaseFirstJob = resolve;
        }),
    );

    worker.onModuleInit();
    // Overlapping enqueue and interval tick should hit the isRunning guard
    worker.enqueue('cam-1');
    await jest.advanceTimersByTimeAsync(5000);
    expect(zonesRepository.claimNextSyncJob).toHaveBeenCalledTimes(1);

    releaseFirstJob(null);
    await Promise.resolve();
    await Promise.resolve();

    await jest.advanceTimersByTimeAsync(5000);
    expect(zonesRepository.claimNextSyncJob).toHaveBeenCalledTimes(2);

    worker.onModuleDestroy();
    await jest.advanceTimersByTimeAsync(10000);
    expect(zonesRepository.claimNextSyncJob).toHaveBeenCalledTimes(2);
  });

  it('completes sync job on success and backs off capped at 300s on failures', async () => {
    const { worker, zonesRepository, frigateSyncService } = makeWorker();
    const job: FrigateSyncJobRecord = {
      id: 'job-1',
      camera_id: 'cam-1',
      target_version: 2,
      status: 'PENDING',
      attempt_count: 1,
    };

    zonesRepository.claimNextSyncJob.mockResolvedValueOnce(job);
    worker.enqueue('cam-1');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(frigateSyncService.syncCamera).toHaveBeenCalledWith('cam-1', 2);
    expect(zonesRepository.completeSyncJob).toHaveBeenCalledWith(job);

    // Explicit failure error fields + large attempt_count capped at 300s
    zonesRepository.claimNextSyncJob.mockResolvedValueOnce({ ...job, attempt_count: 10 });
    frigateSyncService.syncCamera.mockResolvedValueOnce({
      success: false,
      errorCode: 'RELOAD_ERR',
      errorMessage: 'Reload timed out',
    });
    worker.enqueue('cam-1');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(zonesRepository.failSyncJob).toHaveBeenCalledWith(
      { ...job, attempt_count: 10 },
      'RELOAD_ERR',
      'Reload timed out',
      5,
      300,
    );

    // Fallback default errorCode & errorMessage
    zonesRepository.claimNextSyncJob.mockResolvedValueOnce(job);
    frigateSyncService.syncCamera.mockResolvedValueOnce({ success: false });
    worker.enqueue('cam-1');
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    expect(zonesRepository.failSyncJob).toHaveBeenLastCalledWith(
      job,
      'FRIGATE_SYNC_FAILED',
      'Không thể đồng bộ cấu hình Frigate.',
      5,
      5,
    );
  });

  it('logs and resets isRunning when drain throws Error or non-Error value', async () => {
    const { worker, zonesRepository } = makeWorker();

    zonesRepository.claimNextSyncJob.mockRejectedValueOnce(new Error('pool closed'));
    worker.enqueue('cam-1');
    await Promise.resolve();
    await Promise.resolve();

    zonesRepository.claimNextSyncJob.mockRejectedValueOnce('raw-string-error');
    worker.enqueue('cam-1');
    await Promise.resolve();
    await Promise.resolve();

    // Still functional after both errors (finally reset isRunning)
    zonesRepository.claimNextSyncJob.mockResolvedValueOnce(null);
    worker.enqueue('cam-1');
    await Promise.resolve();
    await Promise.resolve();
    expect(zonesRepository.claimNextSyncJob).toHaveBeenCalledTimes(3);
  });
});
