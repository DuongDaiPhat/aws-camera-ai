import type { Pool, PoolClient } from 'pg';
import { CamerasRepository } from '../../../src/cameras/cameras.repository';

describe('CamerasRepository', () => {
  const cameraId = '11111111-1111-4111-8111-111111111111';
  const deviceId = '22222222-2222-4222-8222-222222222222';
  const userId = '33333333-3333-4333-8333-333333333333';
  const sampleRow = { id: cameraId, slug: 'living_room', name: 'Living Room' };

  function makeRepo() {
    const client = {
      query: jest.fn(),
      release: jest.fn(),
    };
    const pool = {
      query: jest.fn(),
      connect: jest.fn().mockResolvedValue(client as unknown as PoolClient),
    };
    const repo = new CamerasRepository(pool as unknown as Pool);
    return { repo, pool, client };
  }

  it('finds cameras with optional filters and by id or slug', async () => {
    const { repo, pool } = makeRepo();

    pool.query.mockResolvedValueOnce({ rows: [sampleRow] });
    await expect(repo.findAll()).resolves.toEqual([sampleRow]);
    expect(pool.query).toHaveBeenLastCalledWith(expect.not.stringContaining('WHERE c.'), []);

    pool.query.mockResolvedValueOnce({ rows: [sampleRow] });
    await repo.findAll({ deviceId, isEnabled: false, ownerUserId: userId });
    expect(pool.query).toHaveBeenLastCalledWith(expect.stringContaining('WHERE'), [
      deviceId,
      false,
      userId,
    ]);

    pool.query.mockResolvedValueOnce({ rows: [sampleRow] });
    await expect(repo.findById(cameraId)).resolves.toEqual(sampleRow);
    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(repo.findById(cameraId)).resolves.toBeNull();

    pool.query.mockResolvedValueOnce({ rows: [sampleRow] });
    await expect(repo.findBySlug('living_room')).resolves.toEqual(sampleRow);
    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(repo.findBySlug('missing')).resolves.toBeNull();
  });

  it('updates state inside a transaction and rolls back on error', async () => {
    const { repo, pool, client } = makeRepo();

    client.query.mockResolvedValue({});
    pool.query.mockResolvedValueOnce({ rows: [sampleRow] });
    await expect(repo.updateState(cameraId, true)).resolves.toEqual(sampleRow);
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE camera_sources'), [
      'ONLINE',
      true,
      cameraId,
    ]);

    client.query.mockClear();
    pool.query.mockResolvedValueOnce({ rows: [sampleRow] });
    await repo.updateState(cameraId, false);
    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('UPDATE camera_sources'), [
      'STOPPED',
      false,
      cameraId,
    ]);

    client.query
      .mockResolvedValueOnce({}) // BEGIN
      .mockRejectedValueOnce(new Error('state tx failed'))
      .mockResolvedValueOnce({}); // ROLLBACK
    await expect(repo.updateState(cameraId, true)).rejects.toThrow('state tx failed');
    expect(client.query).toHaveBeenCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledTimes(3);
  });

  it('updates camera fields, handles empty patch & missing rows, and deletes cameras', async () => {
    const { repo, pool } = makeRepo();

    pool.query.mockResolvedValueOnce({ rows: [sampleRow] });
    await expect(repo.update(cameraId, {})).resolves.toEqual(sampleRow);

    pool.query.mockResolvedValueOnce({ rowCount: 0 });
    await expect(repo.update(cameraId, { name: 'Missing' })).resolves.toBeNull();

    pool.query.mockResolvedValueOnce({ rowCount: 1 }).mockResolvedValueOnce({ rows: [sampleRow] });
    await expect(
      repo.update(cameraId, {
        name: 'Cam',
        rtsp_url: 'rtsp://cam/stream',
        fps: 10,
        detect_width: 1280,
        detect_height: 720,
        is_enabled: true,
        detection_enabled: false,
        retention_days: 14,
      }),
    ).resolves.toEqual(sampleRow);

    pool.query.mockResolvedValueOnce({ rowCount: 1 });
    await expect(repo.delete(cameraId)).resolves.toBe(true);
    pool.query.mockResolvedValueOnce({});
    await expect(repo.delete(cameraId)).resolves.toBe(false);
  });

  it('manages sources, Frigate settings, sync jobs, access checks, snapshots, and zones', async () => {
    const { repo, pool } = makeRepo();

    pool.query.mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] });
    await expect(repo.findSourceByCameraId(cameraId)).resolves.toEqual({ camera_id: cameraId });
    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(repo.findSourceByCameraId(cameraId)).resolves.toBeNull();

    pool.query.mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] });
    await repo.upsertSource(cameraId, {});
    expect(pool.query).toHaveBeenLastCalledWith(
      expect.stringContaining(
        'CASE WHEN $10::boolean THEN $3::text ELSE camera_sources.rtsp_url END',
      ),
      [cameraId, null, null, null, null, null, null, null, null, false, false, false, false],
    );

    pool.query.mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] });
    await repo.upsertSource(cameraId, {
      video_object_key: null,
      video_original_name: null,
      status: 'NOT_CONFIGURED',
    });
    expect(pool.query).toHaveBeenLastCalledWith(
      expect.stringContaining(
        'CASE WHEN $11::boolean THEN $4::text ELSE camera_sources.video_object_key END',
      ),
      [
        cameraId,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        'NOT_CONFIGURED',
        false,
        true,
        true,
        false,
      ],
    );

    pool.query.mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] });
    await repo.upsertSource(cameraId, {
      source_type: 'RTSP',
      rtsp_url: 'rtsp://cam',
      video_object_key: 'k',
      video_original_name: 'v.mp4',
      video_loop: false,
      transport: 'UDP',
      webcam_device_label: 'Front',
      status: 'ONLINE',
    });
    expect(pool.query).toHaveBeenLastCalledWith(
      expect.stringContaining(
        'CASE WHEN $13::boolean THEN $8::text ELSE camera_sources.webcam_device_label END',
      ),
      [
        cameraId,
        'RTSP',
        'rtsp://cam',
        'k',
        'v.mp4',
        false,
        'UDP',
        'Front',
        'ONLINE',
        true,
        true,
        true,
        true,
      ],
    );

    pool.query.mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] });
    await repo.upsertSource(cameraId, {
      rtsp_url: null,
      video_object_key: null,
      video_original_name: null,
      webcam_device_label: null,
    });
    expect(pool.query).toHaveBeenLastCalledWith(
      expect.stringContaining(
        'CASE WHEN $12::boolean THEN $5::text ELSE camera_sources.video_original_name END',
      ),
      [cameraId, null, null, null, null, null, null, null, null, true, true, true, true],
    );

    pool.query.mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] });
    await expect(repo.findFrigateSettingsByCameraId(cameraId)).resolves.toBeTruthy();
    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(repo.findFrigateSettingsByCameraId(cameraId)).resolves.toBeNull();

    pool.query.mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] });
    await repo.updateFrigateSettings(cameraId, {});
    pool.query.mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] });
    await repo.updateFrigateSettings(cameraId, {
      sync_status: 'SYNCED',
      sync_error_code: 'E',
      sync_error_message: 'M',
      applied_version: 2,
      config_version: 2,
      managed_zone_slugs: ['z1'],
    });

    pool.query.mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] });
    await repo.saveFrigateConfiguration(cameraId, {
      detect_width: 640,
      detect_height: 480,
      detect_fps: 5,
      min_initialized_frames: 3,
      max_disappeared_frames: 15,
      person_min_score: 0.6,
      person_threshold: 0.7,
      person_min_area: 1000,
      snapshots_enabled: true,
      snapshot_bounding_box: false,
      recording_enabled: true,
      detection_retention_days: 7,
    });
    pool.query.mockResolvedValueOnce({ rows: [{ camera_id: cameraId }] });
    await repo.saveFrigateConfiguration(cameraId, {});

    pool.query.mockResolvedValueOnce({ rows: [{ config_version: 3 }] });
    await expect(repo.bumpFrigateConfigVersion(cameraId)).resolves.toBe(3);

    pool.query.mockResolvedValueOnce({});
    await repo.reopenFrigateSyncJob(cameraId, 3);
    pool.query.mockResolvedValueOnce({});
    await repo.completeFrigateSyncJob(cameraId, 3);

    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(repo.checkCameraAccess(userId, cameraId)).resolves.toBe('NOT_FOUND');
    pool.query.mockResolvedValueOnce({ rows: [{ allowed: true }] });
    await expect(repo.checkCameraAccess(userId, cameraId)).resolves.toBe('ALLOWED');
    pool.query.mockResolvedValueOnce({ rows: [{ allowed: false }] });
    await expect(repo.checkCameraAccess(userId, cameraId)).resolves.toBe('FORBIDDEN');

    pool.query.mockResolvedValueOnce({ rows: [{ object_key: 'snap.jpg' }] });
    await expect(repo.findLatestSnapshotKey(cameraId)).resolves.toBe('snap.jpg');
    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(repo.findLatestSnapshotKey(cameraId)).resolves.toBeNull();

    pool.query.mockResolvedValueOnce({ rows: [{ id: 'z1' }] });
    await expect(repo.findZonesByCameraId(cameraId)).resolves.toEqual([{ id: 'z1' }]);
  });
});
