import { Logger } from '@nestjs/common';
import type { Pool } from 'pg';
import { CameraSourcesRepository } from '../../../src/camera-sources/camera-sources.repository';
import { CameraSourcesService } from '../../../src/camera-sources/camera-sources.service';
import type { MediaMtxService } from '../../../src/camera-sources/media-mtx.service';
import type { RtspSourceTesterService } from '../../../src/camera-sources/rtsp-source-tester.service';
import type { ISourceRunner } from '../../../src/camera-sources/source-runner.interface';

describe('CameraSourcesRepository', () => {
  const query = jest.fn();
  const repository = new CameraSourcesRepository({ query } as unknown as Pool);

  beforeEach(() => query.mockReset());

  it('loads enabled RTSP sources with a configured URL and excludes stopped sources', async () => {
    const rows = [
      { cameraId: 'camera-1', slug: 'front', rtspUrl: 'rtsp://192.0.2.1/front', transport: 'UDP' },
    ];
    query.mockResolvedValue({ rows });

    await expect(repository.findActiveRtspSources()).resolves.toEqual(rows);
    expect(query).toHaveBeenCalledWith(
      expect.stringMatching(
        /c\.is_enabled AND s\.source_type = 'RTSP'\s+AND s\.status <> 'STOPPED'\s+AND COALESCE\(s\.rtsp_url, c\.rtsp_url\) IS NOT NULL/,
      ),
    );
  });

  it('passes the requesting actor and denies access when the permission query has no row', async () => {
    query.mockResolvedValueOnce({ rows: [{ allowed: true }] }).mockResolvedValueOnce({ rows: [] });

    await expect(repository.isEnabledMediaPath('front', 'read', 'actor-1')).resolves.toBe(true);
    await expect(repository.isEnabledMediaPath('front', 'publish_browser')).resolves.toBe(false);
    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('can_access_camera($3::uuid,c.id)'),
      ['front', 'read', 'actor-1'],
    );
    expect(query).toHaveBeenNthCalledWith(2, expect.any(String), [
      'front',
      'publish_browser',
      null,
    ]);
  });
});

describe('CameraSourcesService', () => {
  const runner = {
    start: jest.fn(),
    stop: jest.fn(),
    isRunning: jest.fn(),
  };
  const mediaMtx = {
    isOwnRtspPath: jest.fn(),
    revokeBrowserSession: jest.fn(),
    hasActiveSession: jest.fn(),
    createBrowserSession: jest.fn(),
    createBrowserReadSession: jest.fn(),
  };
  const rtspSourceTester = {
    test: jest.fn(),
  };
  const repository = {
    updateRuntimeStatus: jest.fn(),
    findActiveVideoSources: jest.fn(),
    findActiveRtspSources: jest.fn(),
  };
  const service = new CameraSourcesService(
    runner as unknown as ISourceRunner,
    mediaMtx as unknown as MediaMtxService,
    repository as unknown as CameraSourcesRepository,
    rtspSourceTester as unknown as RtspSourceTesterService,
  );
  const externalUrl = 'rtsp://192.0.2.1/front';
  const ownedUrl = 'rtsp://mediamtx:8554/front';

  beforeEach(() => jest.resetAllMocks());

  it('starts an external RTSP relay over TCP by default and records its PID', async () => {
    mediaMtx.isOwnRtspPath.mockReturnValue(false);
    runner.start.mockResolvedValue({ success: true, pid: 123 });

    await service.startCameraSource('camera-1', 'front', 'RTSP', { rtspUrl: externalUrl });

    expect(runner.start).toHaveBeenCalledWith({
      cameraId: 'camera-1',
      slug: 'front',
      rtspUrl: externalUrl,
      transport: 'TCP',
    });
    expect(repository.updateRuntimeStatus).toHaveBeenCalledWith('camera-1', 'STARTING', 123);
  });

  it('records the relay error and leaves the PID empty when the runner fails', async () => {
    const error = { code: 'FFMPEG_ERROR', message: 'Relay failed to start' };
    runner.start.mockResolvedValue({
      success: false,
      errorCode: error.code,
      errorMessage: error.message,
    });

    await service.startCameraSource('camera-1', 'front', 'RTSP', { rtspUrl: externalUrl });

    expect(repository.updateRuntimeStatus).toHaveBeenCalledTimes(1);
    expect(repository.updateRuntimeStatus).toHaveBeenCalledWith('camera-1', 'FAILED', null, error);
  });

  it('waits for a publisher on a MediaMTX-owned RTSP path and revokes the session on stop', async () => {
    mediaMtx.isOwnRtspPath.mockReturnValue(true);

    await service.startCameraSource('camera-1', 'front', 'RTSP', { rtspUrl: ownedUrl });
    await service.stopCameraSource('camera-1');

    expect(runner.start).not.toHaveBeenCalled();
    expect(repository.updateRuntimeStatus).toHaveBeenNthCalledWith(1, 'camera-1', 'STARTING', null);
    expect(runner.stop).toHaveBeenCalledWith('camera-1');
    expect(mediaMtx.revokeBrowserSession).toHaveBeenCalledWith('camera-1');
    expect(repository.updateRuntimeStatus).toHaveBeenNthCalledWith(2, 'camera-1', 'STOPPED', null);
  });

  it('restores managed videos and external RTSP relays on startup', async () => {
    repository.findActiveVideoSources.mockResolvedValue([
      { cameraId: 'video-1', slug: 'sample', videoObjectKey: 'sample.mp4', videoLoop: false },
    ]);
    repository.findActiveRtspSources.mockResolvedValue([
      { cameraId: 'camera-1', slug: 'front', rtspUrl: externalUrl, transport: 'UDP' },
      { cameraId: 'camera-2', slug: 'back', rtspUrl: ownedUrl, transport: 'TCP' },
    ]);
    mediaMtx.isOwnRtspPath.mockImplementation((_slug, url) => url === ownedUrl);
    runner.start.mockResolvedValue({ success: true, pid: 123 });

    await service.onModuleInit();

    expect(runner.start.mock.calls).toEqual([
      [{ cameraId: 'video-1', slug: 'sample', videoPath: 'sample.mp4', loop: false }],
      [{ cameraId: 'camera-1', slug: 'front', rtspUrl: externalUrl, transport: 'UDP' }],
    ]);
    expect(repository.updateRuntimeStatus.mock.calls).toEqual([
      ['video-1', 'STARTING', 123],
      ['camera-1', 'STARTING', 123],
    ]);
  });

  it('logs a failed source lookup and allows module initialization to finish', async () => {
    const error = new Error('Database unavailable');
    repository.findActiveVideoSources.mockResolvedValue([]);
    repository.findActiveRtspSources.mockRejectedValue(error);
    const logError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      await expect(service.onModuleInit()).resolves.toBeUndefined();
      expect(logError).toHaveBeenCalledWith(expect.any(String), error);
      expect(runner.start).not.toHaveBeenCalled();
    } finally {
      logError.mockRestore();
    }
  });

  it('marks cameras offline and exposes local runner and browser session activity', async () => {
    runner.isRunning.mockReturnValue(false);
    mediaMtx.hasActiveSession.mockReturnValue(true);

    await service.markCameraOffline('camera-1');

    expect(repository.updateRuntimeStatus).toHaveBeenCalledWith('camera-1', 'OFFLINE');
    expect(service.isSourceRunning('camera-1')).toBe(false);
    expect(service.hasActiveBrowserSession('camera-1')).toBe(true);
    expect(runner.isRunning).toHaveBeenCalledWith('camera-1');
    expect(mediaMtx.hasActiveSession).toHaveBeenCalledWith('camera-1');
  });

  it('handles BROWSER_WEBCAM, markCameraOnline/Failed, session helpers, and testRtspConnection', async () => {
    await service.startCameraSource('cam-web', 'cam_web', 'BROWSER_WEBCAM');
    expect(repository.updateRuntimeStatus).toHaveBeenCalledWith('cam-web', 'STARTING', null);

    await service.markCameraOnline('cam-web');
    expect(repository.updateRuntimeStatus).toHaveBeenCalledWith('cam-web', 'ONLINE');

    await service.markCameraFailed('cam-web', 'ERR_CODE', 'Failed');
    expect(repository.updateRuntimeStatus).toHaveBeenCalledWith('cam-web', 'FAILED', null, {
      code: 'ERR_CODE',
      message: 'Failed',
    });

    mediaMtx.createBrowserSession.mockReturnValueOnce({
      publishUrl: 'u',
      streamKey: 's',
      token: 't',
      expiresAt: 'e',
    });
    service.createBrowserSession('cam_web', 'cam-web');
    expect(mediaMtx.createBrowserSession).toHaveBeenCalledWith('cam_web', 'cam-web');

    mediaMtx.createBrowserReadSession.mockReturnValueOnce({
      streamUrl: 'u',
      token: 't',
      expiresAt: 'e',
    });
    service.createBrowserReadSession('cam_web', 'cam-web', 'actor-1');
    expect(mediaMtx.createBrowserReadSession).toHaveBeenCalledWith('cam_web', 'cam-web', 'actor-1');

    mediaMtx.revokeBrowserSession.mockReturnValueOnce(true);
    expect(service.revokeBrowserSession('cam-web')).toBe(true);

    rtspSourceTester.test.mockResolvedValueOnce({ success: true, message: 'ok', latencyMs: 12 });
    await expect(service.testRtspConnection('rtsp://cam/live', 'TCP')).resolves.toMatchObject({
      success: true,
    });
  });
});
