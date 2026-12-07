import type { Pool } from 'pg';
import { CameraSourcesRepository } from '../../../src/camera-sources/camera-sources.repository';

describe('CameraSourcesRepository', () => {
  function makeRepo() {
    const pool = { query: jest.fn() };
    const repo = new CameraSourcesRepository(pool as unknown as Pool);
    return { repo, pool };
  }

  it('updates runtime status with optional pid and error fields', async () => {
    const { repo, pool } = makeRepo();
    pool.query.mockResolvedValue({});

    await repo.updateRuntimeStatus('cam-1', 'ONLINE', 4321);
    expect(pool.query).toHaveBeenLastCalledWith(expect.stringContaining('UPDATE camera_sources'), [
      'ONLINE',
      '4321',
      null,
      null,
      'cam-1',
    ]);

    await repo.updateRuntimeStatus('cam-1', 'FAILED', null, {
      code: 'FFMPEG_EXIT',
      message: 'Broken pipe',
    });
    expect(pool.query).toHaveBeenLastCalledWith(expect.stringContaining('UPDATE camera_sources'), [
      'FAILED',
      null,
      'FFMPEG_EXIT',
      'Broken pipe',
      'cam-1',
    ]);
  });

  it('queries active video and RTSP sources cleanly', async () => {
    const { repo, pool } = makeRepo();

    pool.query.mockResolvedValueOnce({
      rows: [
        {
          camera_id: 'cam-1',
          slug: 'cam_1',
          video_object_key: 'obj.mp4',
          video_loop: null,
        },
      ],
    });
    await expect(repo.findActiveVideoSources()).resolves.toEqual([
      { cameraId: 'cam-1', slug: 'cam_1', videoObjectKey: 'obj.mp4', videoLoop: true },
    ]);

    pool.query.mockResolvedValueOnce({
      rows: [{ cameraId: 'cam-2', slug: 'cam_2', rtspUrl: 'rtsp://x', transport: 'TCP' }],
    });
    await expect(repo.findActiveRtspSources()).resolves.toHaveLength(1);
  });

  it('checks enabled media path access with and without actorId', async () => {
    const { repo, pool } = makeRepo();

    pool.query.mockResolvedValueOnce({ rows: [{ allowed: true }] });
    await expect(repo.isEnabledMediaPath('cam_1', 'read', 'user-1')).resolves.toBe(true);
    expect(pool.query).toHaveBeenLastCalledWith(expect.stringContaining('can_access_camera'), [
      'cam_1',
      'read',
      'user-1',
    ]);

    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(repo.isEnabledMediaPath('cam_1', 'publish')).resolves.toBe(false);
    expect(pool.query).toHaveBeenLastCalledWith(expect.stringContaining('can_access_camera'), [
      'cam_1',
      'publish',
      null,
    ]);
  });
});
