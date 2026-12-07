import type { Pool } from 'pg';
import { FallIncidentRepository } from '../../../src/fall-detection/repository/fall-incident.repository';

describe('FallIncidentRepository', () => {
  function setup() {
    const client = {
      query: jest.fn(),
      release: jest.fn(),
    };
    const pool = {
      connect: jest.fn().mockResolvedValue(client),
      query: jest.fn(),
    };
    const repo = new FallIncidentRepository(pool as unknown as Pool);
    return { repo, pool, client };
  }

  const baseInput = {
    cameraId: 'cam-1',
    sourceSessionId: 'sess-1',
    trackId: 'track-1',
    episodeId: 'ep-1',
    candidateStartedAt: new Date('2026-10-18T00:00:10.000Z'),
    confirmedAt: new Date('2026-10-18T00:00:14.000Z'),
    modelVersion: 'pose-v1',
    ruleSnapshot: { immobileSeconds: 4 },
    resultId: 'res-1',
    pendingPayload: { schemaVersion: 1, eventId: '', resultId: 'res-1' } as never,
  };

  it('creates a confirmed incident inside a transaction and commits', async () => {
    const { repo, client } = setup();
    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({}) // advisory lock
      .mockResolvedValueOnce({ rows: [] }) // existing
      .mockResolvedValueOnce({ rows: [{ id: 'evt-new' }] }) // INSERT events
      .mockResolvedValueOnce({ rows: [{ id: 'inc-new' }] }) // INSERT fall_incidents
      .mockResolvedValueOnce({}); // COMMIT

    const result = await repo.createConfirmedIncident(baseInput);

    expect(result).toMatchObject({
      eventId: 'evt-new',
      fallIncidentId: 'inc-new',
      resultId: 'res-1',
      isNew: true,
      deliveryStatus: 'PENDING',
    });
    expect(result.pendingPayload.eventId).toBe('evt-new');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('returns existing deduplicated incident without inserting duplicates', async () => {
    const { repo, client } = setup();
    client.query
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'inc-old',
            event_id: 'evt-old',
            result_id: 'res-old',
            pending_payload: { eventId: 'evt-old' },
            delivery_status: 'APPLIED',
          },
        ],
      })
      .mockResolvedValueOnce({});

    const result = await repo.createConfirmedIncident(baseInput);

    expect(result).toEqual({
      eventId: 'evt-old',
      fallIncidentId: 'inc-old',
      resultId: 'res-old',
      isNew: false,
      pendingPayload: { eventId: 'evt-old' },
      deliveryStatus: 'APPLIED',
    });
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('rolls back and rethrows when confirmedAt is not after candidateStartedAt', async () => {
    const { repo, client } = setup();
    client.query
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({});

    await expect(
      repo.createConfirmedIncident({
        ...baseInput,
        confirmedAt: baseInput.candidateStartedAt,
      }),
    ).rejects.toThrow('Invalid fall evidence time order');

    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(1);
  });

  it('handles markApplied, claimPending, and releaseForRetry queries', async () => {
    const { repo, pool } = setup();
    pool.query
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ rows: [{ id: 'inc-1', lease_token: 'lease-1' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({});

    await repo.markApplied('inc-1');
    await repo.markApplied('inc-1', 'lease-1');
    await expect(repo.claimPending()).resolves.toEqual({ id: 'inc-1', lease_token: 'lease-1' });
    await expect(repo.claimPending()).resolves.toBeNull();
    await repo.releaseForRetry('inc-1', 'lease-1', 'transient failure');

    expect(pool.query).toHaveBeenCalledTimes(5);
  });
});
