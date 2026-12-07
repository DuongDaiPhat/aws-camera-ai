import { FallDeliveryWorker } from '../../../src/fall-detection/fall-delivery.worker';
import type { AiResultsService } from '../../../src/ai-results/ai-results.service';
import type { FallIncidentRepository } from '../../../src/fall-detection/repository/fall-incident.repository';

describe('FallDeliveryWorker', () => {
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function setup() {
    const repository = {
      claimPending: jest.fn().mockResolvedValue(null),
      markApplied: jest.fn().mockResolvedValue(undefined),
      releaseForRetry: jest.fn().mockResolvedValue(undefined),
    };
    const aiResults = {
      submit: jest.fn().mockResolvedValue({ disposition: 'ACCEPTED' }),
    };
    const worker = new FallDeliveryWorker(
      repository as unknown as FallIncidentRepository,
      aiResults as unknown as AiResultsService,
    );
    return { worker, repository, aiResults };
  }

  it('claims pending incident, submits payload, and marks applied for ACCEPTED or DUPLICATE', async () => {
    const { worker, repository, aiResults } = setup();
    const incident = {
      id: 'inc-1',
      event_id: 'evt-1',
      lease_token: 'lease-1',
      pending_payload: { schemaVersion: 1 },
    };
    repository.claimPending
      .mockResolvedValueOnce(incident)
      .mockResolvedValueOnce({ ...incident, id: 'inc-2', lease_token: 'lease-2' });
    aiResults.submit
      .mockResolvedValueOnce({ disposition: 'ACCEPTED' })
      .mockResolvedValueOnce({ disposition: 'DUPLICATE' });

    await worker.tick();
    await worker.tick();

    expect(aiResults.submit).toHaveBeenCalledTimes(2);
    expect(repository.markApplied).toHaveBeenNthCalledWith(1, 'inc-1', 'lease-1');
    expect(repository.markApplied).toHaveBeenNthCalledWith(2, 'inc-2', 'lease-2');
    expect(repository.releaseForRetry).not.toHaveBeenCalled();
  });

  it('releases lease for retry when AI submission fails or returns non-applied disposition', async () => {
    const { worker, repository, aiResults } = setup();
    const incident = {
      id: 'inc-1',
      event_id: 'evt-1',
      lease_token: 'lease-1',
      pending_payload: { schemaVersion: 1 },
    };
    repository.claimPending.mockResolvedValueOnce(incident).mockResolvedValueOnce(incident);
    aiResults.submit
      .mockResolvedValueOnce({ disposition: 'STALE' })
      .mockRejectedValueOnce(new Error('submit failed'));

    await worker.tick();
    await worker.tick();

    expect(repository.markApplied).not.toHaveBeenCalled();
    expect(repository.releaseForRetry).toHaveBeenNthCalledWith(
      1,
      'inc-1',
      'lease-1',
      'Fall submission was not applied: STALE',
    );
    expect(repository.releaseForRetry).toHaveBeenNthCalledWith(
      2,
      'inc-1',
      'lease-1',
      'submit failed',
    );
  });

  it('guards concurrent ticks, handles claimPending errors, and manages interval lifecycle', async () => {
    jest.useFakeTimers();
    const { worker, repository } = setup();

    let resolveClaim: ((value: null) => void) | undefined;
    repository.claimPending.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClaim = resolve;
        }),
    );

    const first = worker.tick();
    const second = worker.tick();
    expect(repository.claimPending).toHaveBeenCalledTimes(1);
    resolveClaim?.(null);
    await Promise.all([first, second]);

    repository.claimPending.mockRejectedValueOnce(new Error('pool down'));
    await expect(worker.tick()).resolves.toBeUndefined();

    worker.onModuleInit();
    await jest.advanceTimersByTimeAsync(1000);
    expect(repository.claimPending.mock.calls.length).toBeGreaterThanOrEqual(2);
    worker.onModuleDestroy();
  });
});
