import type { Pool, PoolClient } from 'pg';
import {
  ZonesRepository,
  type FrigateSyncJobRecord,
  type ZoneRecord,
  type ZoneValues,
} from '../../../src/zones/zones.repository';

describe('ZonesRepository', () => {
  const cameraId = '11111111-1111-4111-8111-111111111111';
  const zoneId = '22222222-2222-4222-8222-222222222222';
  const sampleZone: ZoneRecord = {
    id: zoneId,
    camera_id: cameraId,
    name: 'Ban cong',
    slug: 'ban_cong',
    zone_type: 'RESTRICTED',
    polygon: [
      [0.1, 0.1],
      [0.9, 0.1],
      [0.9, 0.9],
    ],
    min_dwell_seconds: 2,
    active_from: null,
    active_to: null,
    is_enabled: true,
  };
  const values: ZoneValues = {
    name: 'Ban cong',
    slug: 'ban_cong',
    zoneType: 'RESTRICTED',
    polygon: sampleZone.polygon,
    minDwellSeconds: 2,
    activeFrom: null,
    activeTo: null,
    isEnabled: true,
  };

  function makeRepo() {
    const client = {
      query: jest.fn(),
      release: jest.fn(),
    };
    const pool = {
      query: jest.fn(),
      connect: jest.fn().mockResolvedValue(client as unknown as PoolClient),
    };
    const repo = new ZonesRepository(pool as unknown as Pool);
    return { repo, pool, client };
  }

  it('queries cameraExists, listByCameraId, and findById including missing branches', async () => {
    const { repo, pool } = makeRepo();

    pool.query.mockResolvedValueOnce({ rowCount: 1 });
    await expect(repo.cameraExists(cameraId)).resolves.toBe(true);

    pool.query.mockResolvedValueOnce({ rowCount: 0 });
    await expect(repo.cameraExists(cameraId)).resolves.toBe(false);

    pool.query.mockResolvedValueOnce({});
    await expect(repo.cameraExists(cameraId)).resolves.toBe(false);

    pool.query.mockResolvedValueOnce({ rows: [sampleZone] });
    await expect(repo.listByCameraId(cameraId)).resolves.toEqual([sampleZone]);

    pool.query.mockResolvedValueOnce({ rows: [sampleZone] });
    await expect(repo.findById(zoneId)).resolves.toEqual(sampleZone);

    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(repo.findById(zoneId)).resolves.toBeNull();
  });

  it('creates, updates, and deletes zones inside transactions with version bump and rollback on error', async () => {
    const { repo, client } = makeRepo();

    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({}) // lockCamera
      .mockResolvedValueOnce({ rows: [sampleZone] }) // INSERT zone
      .mockResolvedValueOnce({ rows: [{ config_version: 5 }] }) // bump version
      .mockResolvedValueOnce({}) // upsert sync job
      .mockResolvedValueOnce({}); // COMMIT

    await expect(repo.create(cameraId, values)).resolves.toEqual({ zone: sampleZone, version: 5 });
    expect(client.release).toHaveBeenCalledTimes(1);

    // update when zone missing
    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [] }) // SELECT FOR UPDATE
      .mockResolvedValueOnce({}); // COMMIT
    await expect(repo.update(zoneId, values)).resolves.toBeNull();

    // update when zone present
    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [sampleZone] }) // SELECT FOR UPDATE
      .mockResolvedValueOnce({}) // lockCamera
      .mockResolvedValueOnce({ rows: [sampleZone] }) // UPDATE
      .mockResolvedValueOnce({ rows: [{ config_version: 6 }] }) // bump version
      .mockResolvedValueOnce({}) // upsert sync job
      .mockResolvedValueOnce({}); // COMMIT
    await expect(repo.update(zoneId, values)).resolves.toEqual({ zone: sampleZone, version: 6 });

    // delete when missing
    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [] }) // SELECT camera_id
      .mockResolvedValueOnce({}); // COMMIT
    await expect(repo.delete(zoneId)).resolves.toBeNull();

    // delete when found
    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] })
      .mockResolvedValueOnce({}) // lockCamera
      .mockResolvedValueOnce({}) // DELETE
      .mockResolvedValueOnce({ rows: [{ config_version: 7 }] }) // bump version
      .mockResolvedValueOnce({}) // upsert sync job
      .mockResolvedValueOnce({}); // COMMIT
    await expect(repo.delete(zoneId)).resolves.toEqual({ cameraId, version: 7 });

    // rollback on SQL error
    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockRejectedValueOnce(new Error('tx failed'))
      .mockResolvedValueOnce({}); // ROLLBACK
    await expect(repo.delete(zoneId)).rejects.toThrow('tx failed');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
  });

  it('claims, completes, fails, and retries Frigate sync jobs', async () => {
    const { repo, pool, client } = makeRepo();
    const job: FrigateSyncJobRecord = {
      id: 'job-1',
      camera_id: cameraId,
      target_version: 4,
      status: 'PENDING',
      attempt_count: 1,
    };

    // claimNextSyncJob with cameraId -> empty
    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({}); // COMMIT
    await expect(repo.claimNextSyncJob(cameraId)).resolves.toBeNull();

    // claimNextSyncJob without cameraId -> returns claimed job
    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [job] })
      .mockResolvedValueOnce({ rows: [{ ...job, attempt_count: 2 }] })
      .mockResolvedValueOnce({}); // COMMIT
    await expect(repo.claimNextSyncJob()).resolves.toEqual({ ...job, attempt_count: 2 });

    pool.query.mockResolvedValueOnce({});
    await repo.completeSyncJob(job);
    expect(pool.query).toHaveBeenCalledWith(expect.stringContaining("status = 'SYNCED'"), [
      'job-1',
      4,
    ]);

    pool.query.mockResolvedValueOnce({});
    await repo.failSyncJob({ ...job, attempt_count: 2 }, 'ERR', 'msg', 5, 10);
    expect(pool.query).toHaveBeenLastCalledWith(
      expect.stringContaining('frigate_sync_status_enum'),
      ['job-1', 4, 'PENDING', 10, 'ERR', 'msg'],
    );

    pool.query.mockResolvedValueOnce({});
    await repo.failSyncJob({ ...job, attempt_count: 5 }, 'ERR', 'msg', 5, 300);
    expect(pool.query).toHaveBeenLastCalledWith(
      expect.stringContaining('frigate_sync_status_enum'),
      ['job-1', 4, 'FAILED', 300, 'ERR', 'msg'],
    );

    pool.query.mockResolvedValueOnce({ rows: [{ target_version: 9 }] });
    await expect(repo.retrySync(cameraId)).resolves.toBe(9);

    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(repo.retrySync(cameraId)).resolves.toBeNull();
  });
});
