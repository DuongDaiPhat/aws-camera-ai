import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { FrigateSyncService } from '../../../src/frigate/frigate-sync.service';
import { FrigateClientService } from '../../../src/frigate/frigate-client.service';
import { FrigateConfigService } from '../../../src/frigate/frigate-config.service';
import { CamerasRepository } from '../../../src/cameras/cameras.repository';
import type { CameraAggregateRecord } from '../../../src/cameras/cameras.types';

describe('FrigateSyncService', () => {
  let service: FrigateSyncService;
  let camerasRepository: jest.Mocked<CamerasRepository>;
  let frigateClient: jest.Mocked<FrigateClientService>;
  let frigateConfig: jest.Mocked<FrigateConfigService>;

  const mockCamera: CameraAggregateRecord = {
    id: 'c1111111-1111-1111-1111-111111111111',
    device_id: 'd1111111-1111-1111-1111-111111111111',
    name: 'Camera Cổng Chính',
    slug: 'camera_cong_chinh',
    rtsp_url: 'rtsp://admin:secret@192.168.1.100:554/stream1',
    detect_width: 1280,
    detect_height: 720,
    fps: 5,
    timezone: 'Asia/Ho_Chi_Minh',
    is_enabled: true,
    detection_enabled: true,
    retention_days: 7,
    created_at: new Date(),
    updated_at: new Date(),
    source_id: 's111',
    source_type_val: 'RTSP',
    source_rtsp_url: 'rtsp://admin:secret@192.168.1.100:554/stream1',
    source_video_key: null,
    source_video_name: null,
    source_video_loop: null,
    source_transport: 'TCP',
    source_status: 'ONLINE',
    source_error_code: null,
    source_error_msg: null,
    config_version: 2,
    applied_version: 2,
    sync_status: 'SYNCED',
    sync_error_code: null,
    sync_error_message: null,
    zone_count: 0,
  };

  beforeEach(async () => {
    const mockRepo = {
      findById: jest.fn(),
      findFrigateSettingsByCameraId: jest.fn(),
      updateFrigateSettings: jest.fn(),
    };

    const mockClient = {
      getRuntimeState: jest
        .fn()
        .mockResolvedValueOnce({ rawConfig: 'cameras: {}', startedAt: 100 })
        .mockResolvedValue({ rawConfig: 'cameras: {}', startedAt: 200 }),
      getRawConfig: jest.fn(),
      saveConfig: jest.fn(),
      restart: jest.fn(),
      setCameraDetection: jest.fn(),
      probeCameraReceivingFrames: jest.fn(),
    };

    const mockConfig = {
      generateUpdatedConfig: jest.fn(),
      hasAppliedSettings: jest.fn().mockReturnValue(true),
      hasSameConfig: jest.fn().mockReturnValue(false),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FrigateSyncService,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string, fallback: string) => {
              const values: Record<string, string> = {
                MEDIAMTX_RTSP_URL: 'rtsp://mediamtx:8554',
                FRIGATE_URL: 'http://frigate:5000',
                MEDIAMTX_PUBLISH_USERNAME: 'cam-internal',
                MEDIAMTX_PUBLISH_PASSWORD: 'local-secret',
              };
              return values[key] ?? fallback;
            }),
          },
        },
        { provide: CamerasRepository, useValue: mockRepo },
        { provide: FrigateClientService, useValue: mockClient },
        { provide: FrigateConfigService, useValue: mockConfig },
      ],
    }).compile();

    service = module.get<FrigateSyncService>(FrigateSyncService);
    camerasRepository = module.get(CamerasRepository);
    frigateClient = module.get(FrigateClientService);
    frigateConfig = module.get(FrigateConfigService);
  });

  it('dong bo thanh cong va cap nhat Database trang thai SYNCED', async () => {
    camerasRepository.findById.mockResolvedValueOnce(mockCamera);
    camerasRepository.findFrigateSettingsByCameraId.mockResolvedValue({
      camera_id: mockCamera.id,
      detect_width: 1280,
      detect_height: 720,
      detect_fps: 5,
      min_initialized_frames: 3,
      max_disappeared_frames: 10,
      person_min_score: 0.5,
      person_threshold: 0.7,
      person_min_area: 500,
      snapshots_enabled: true,
      snapshot_bounding_box: true,
      recording_enabled: false,
      detection_retention_days: 7,
      config_version: 2,
      applied_version: 1,
      sync_status: 'PENDING',
      sync_error_code: null,
      sync_error_message: null,
      updated_at: new Date(),
    });

    frigateClient.getRawConfig.mockResolvedValueOnce('mqtt: { host: mosquitto }');
    frigateConfig.generateUpdatedConfig.mockReturnValueOnce('cameras: { camera_cong_chinh: {} }');
    frigateClient.saveConfig.mockResolvedValueOnce(true);

    camerasRepository.updateFrigateSettings.mockResolvedValueOnce({
      camera_id: mockCamera.id,
      detect_width: 1280,
      detect_height: 720,
      detect_fps: 5,
      min_initialized_frames: 3,
      max_disappeared_frames: 10,
      person_min_score: 0.5,
      person_threshold: 0.7,
      person_min_area: 500,
      snapshots_enabled: true,
      snapshot_bounding_box: true,
      recording_enabled: false,
      detection_retention_days: 7,
      config_version: 2,
      applied_version: 2,
      sync_status: 'SYNCED',
      sync_error_code: null,
      sync_error_message: null,
      updated_at: new Date(),
    });

    const result = await service.syncCamera(mockCamera.id);

    expect(result.success).toBe(true);
    expect(result.syncStatus).toBe('SYNCED');
    expect(frigateClient.saveConfig).toHaveBeenCalledWith('cameras: { camera_cong_chinh: {} }');
    expect(camerasRepository.updateFrigateSettings).toHaveBeenCalledWith(
      mockCamera.id,
      expect.objectContaining({ sync_status: 'SYNCED' }),
    );
  });

  it('truyen RTSP base URL co credential va khong lap camera slug cho nguon webcam', async () => {
    const browserCamera: CameraAggregateRecord = {
      ...mockCamera,
      source_type_val: 'BROWSER_WEBCAM',
      rtsp_url: '',
      source_rtsp_url: null,
    };
    camerasRepository.findById.mockResolvedValueOnce(browserCamera);
    camerasRepository.findFrigateSettingsByCameraId.mockResolvedValue({
      camera_id: browserCamera.id,
      detect_width: 1280,
      detect_height: 720,
      detect_fps: 5,
      min_initialized_frames: 3,
      max_disappeared_frames: 10,
      person_min_score: 0.5,
      person_threshold: 0.7,
      person_min_area: 500,
      snapshots_enabled: true,
      snapshot_bounding_box: true,
      recording_enabled: false,
      detection_retention_days: 7,
      config_version: 2,
      applied_version: 1,
      sync_status: 'PENDING',
      sync_error_code: null,
      sync_error_message: null,
      updated_at: new Date(),
    });
    frigateClient.getRawConfig.mockResolvedValueOnce('mqtt: {}');
    frigateConfig.generateUpdatedConfig.mockReturnValueOnce('cameras: {}');
    frigateClient.saveConfig.mockResolvedValueOnce(true);
    camerasRepository.updateFrigateSettings.mockResolvedValueOnce({} as any);

    await service.syncCamera(browserCamera.id);

    expect(frigateConfig.generateUpdatedConfig).toHaveBeenCalledWith(
      'mqtt: {}',
      expect.objectContaining({
        mediamtxRtspBaseUrl: 'rtsp://cam-internal:local-secret@mediamtx:8554',
      }),
    );
  });

  it('chan dong bo song song tren cung mot camera nho co che mutex lock', async () => {
    camerasRepository.findById.mockImplementation(async () => {
      // Mo phong do tre xu ly Frigate API
      await new Promise((resolve) => setTimeout(resolve, 50));
      return mockCamera;
    });
    camerasRepository.findFrigateSettingsByCameraId.mockResolvedValue({
      camera_id: mockCamera.id,
      detect_width: 1280,
      detect_height: 720,
      detect_fps: 5,
      min_initialized_frames: 3,
      max_disappeared_frames: 10,
      person_min_score: 0.5,
      person_threshold: 0.7,
      person_min_area: 500,
      snapshots_enabled: true,
      snapshot_bounding_box: true,
      recording_enabled: false,
      detection_retention_days: 7,
      config_version: 2,
      applied_version: 1,
      sync_status: 'PENDING',
      sync_error_code: null,
      sync_error_message: null,
      updated_at: new Date(),
    });
    frigateClient.getRawConfig.mockResolvedValue('mqtt: {}');
    frigateConfig.generateUpdatedConfig.mockReturnValue('updated: {}');
    frigateClient.saveConfig.mockResolvedValue(true);
    camerasRepository.updateFrigateSettings.mockResolvedValue({} as any);

    // Goi dong thoi 2 lan
    const promise1 = service.syncCamera(mockCamera.id);
    const promise2 = service.syncCamera(mockCamera.id);

    const [res1, res2] = await Promise.all([promise1, promise2]);

    // Mot trong 2 request phai bi chan voi CAMERA_ALREADY_TRANSITIONING
    const blockedRes = !res1.success ? res1 : res2;
    expect(blockedRes.success).toBe(false);
    expect(blockedRes.errorCode).toBe('CAMERA_ALREADY_TRANSITIONING');
  });

  it('tra ve loi khi khong tim thay camera', async () => {
    camerasRepository.findById.mockResolvedValueOnce(null);

    const res = await service.syncCamera('non-existent-id');

    expect(res.success).toBe(false);
    expect(res.errorCode).toBe('CAMERA_NOT_FOUND');
  });

  it('holds the sync lock until Frigate restarts and the running settings match', async () => {
    jest.useFakeTimers();
    try {
      camerasRepository.findById.mockResolvedValue(mockCamera);
      camerasRepository.findFrigateSettingsByCameraId.mockResolvedValue(null);
      camerasRepository.updateFrigateSettings.mockResolvedValue({ config_version: 1 } as any);
      frigateClient.getRawConfig.mockResolvedValue('cameras: {}');
      frigateConfig.generateUpdatedConfig.mockReturnValue('cameras: {}');
      frigateClient.saveConfig.mockResolvedValue(true);
      const runtime = (frigateClient as any).getRuntimeState as jest.Mock;
      runtime.mockReset().mockResolvedValue({ rawConfig: 'cameras: {}', startedAt: 100 });
      const pending = service.syncCamera(mockCamera.id);
      await jest.advanceTimersByTimeAsync(1500);
      expect(camerasRepository.updateFrigateSettings).not.toHaveBeenCalled();
      expect((await service.syncCamera(mockCamera.id)).errorCode).toBe(
        'CAMERA_ALREADY_TRANSITIONING',
      );
      runtime.mockResolvedValue({ rawConfig: 'cameras: {}', startedAt: 200 });
      (frigateConfig as any).hasAppliedSettings.mockReturnValue(false);
      await jest.advanceTimersByTimeAsync(500);
      expect(camerasRepository.updateFrigateSettings).not.toHaveBeenCalled();
      runtime.mockRejectedValueOnce(new Error('Frigate trả về mã lỗi: 500'));
      (frigateConfig as any).hasAppliedSettings.mockReturnValue(true);
      await jest.advanceTimersByTimeAsync(1000);
      expect((await pending).success).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('reconciles an already running configuration without restarting other cameras', async () => {
    camerasRepository.findById.mockResolvedValue(mockCamera);
    camerasRepository.findFrigateSettingsByCameraId.mockResolvedValue(null);
    camerasRepository.updateFrigateSettings.mockResolvedValue({ config_version: 1 } as any);
    frigateClient.getRawConfig.mockResolvedValue('cameras: {}');
    frigateConfig.generateUpdatedConfig.mockReturnValue('cameras: {}');
    frigateConfig.hasSameConfig.mockReturnValue(true);

    const result = await service.syncCamera(mockCamera.id);

    expect(result.syncStatus).toBe('SYNCED');
    expect(frigateClient.saveConfig).not.toHaveBeenCalled();
    expect(frigateClient.getRuntimeState).toHaveBeenCalledTimes(1);
  });

  it('waits through a restart outage before preparing the next configuration', async () => {
    jest.useFakeTimers();
    try {
      camerasRepository.findById.mockResolvedValue(mockCamera);
      camerasRepository.findFrigateSettingsByCameraId.mockResolvedValue(null);
      camerasRepository.updateFrigateSettings.mockResolvedValue({ config_version: 1 } as any);
      frigateClient.getRawConfig.mockResolvedValue('cameras: {}');
      frigateConfig.generateUpdatedConfig.mockReturnValue('cameras: {}');
      frigateClient.saveConfig.mockResolvedValue(true);
      (frigateClient as any).getRuntimeState
        .mockReset()
        .mockRejectedValueOnce(new Error('Frigate trả về mã lỗi: 500'))
        .mockResolvedValueOnce({ rawConfig: 'cameras: {}', startedAt: 100 })
        .mockResolvedValue({ rawConfig: 'cameras: {}', startedAt: 200 });
      const pending = service.syncCamera(mockCamera.id);
      await jest.advanceTimersByTimeAsync(1000);
      expect((await pending).success).toBe(true);
      expect(frigateClient.saveConfig).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('xu ly loi Frigate API offline va danh dau FAILED vao DB', async () => {
    camerasRepository.findById.mockResolvedValueOnce(mockCamera);
    camerasRepository.findFrigateSettingsByCameraId.mockResolvedValueOnce(null);
    frigateClient.getRawConfig.mockRejectedValueOnce(
      new Error('fetch failed: ECONNREFUSED 127.0.0.1:5000'),
    );

    const res = await service.syncCamera(mockCamera.id);

    expect(res.success).toBe(false);
    expect(res.syncStatus).toBe('FAILED');
    expect(res.errorCode).toBe('FRIGATE_SYNC_FAILED');
    expect(res.errorMessage).toContain('ECONNREFUSED');
    expect(camerasRepository.updateFrigateSettings).toHaveBeenCalledWith(
      mockCamera.id,
      expect.objectContaining({
        sync_status: 'FAILED',
        sync_error_code: 'FRIGATE_SYNC_FAILED',
      }),
    );
  });

  it('delegates probeCameraReceivingFrames and returns null on client errors', async () => {
    frigateClient.probeCameraReceivingFrames
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('network down'));

    await expect(service.probeCameraReceivingFrames('cam_1')).resolves.toBe(true);
    await expect(service.probeCameraReceivingFrames('cam_1')).resolves.toBe(false);
    await expect(service.probeCameraReceivingFrames('cam_1')).resolves.toBeNull();
  });

  it('handles expectedVersion conflicts, zone sync tracking, non-Error catch, waitForCameraFrames, and isCameraReceivingFrames', async () => {
    camerasRepository.findById.mockResolvedValue(mockCamera);
    camerasRepository.findFrigateSettingsByCameraId.mockResolvedValueOnce({
      config_version: 5,
    } as any);
    const earlyConflict = await service.syncCamera(mockCamera.id, 4);
    expect(earlyConflict).toMatchObject({ success: false, errorCode: 'CONFIG_VERSION_CONFLICT' });

    // Mid-sync version drift
    camerasRepository.findFrigateSettingsByCameraId
      .mockResolvedValueOnce({ config_version: 2 } as any)
      .mockResolvedValueOnce({ config_version: 3 } as any);
    (frigateClient.getRuntimeState as jest.Mock).mockResolvedValue({
      rawConfig: 'cameras: {}',
      startedAt: 100,
    });
    frigateClient.getRawConfig.mockResolvedValueOnce('cameras: {}');
    const midConflict = await service.syncCamera(mockCamera.id, 2);
    expect(midConflict).toMatchObject({ success: false, errorCode: 'CONFIG_VERSION_CONFLICT' });

    // Post-apply version drift triggers catch + credential redaction
    camerasRepository.findFrigateSettingsByCameraId
      .mockResolvedValueOnce({ config_version: 2, managed_zone_slugs: ['old_zone'] } as any)
      .mockResolvedValueOnce({ config_version: 2 } as any)
      .mockResolvedValueOnce({ config_version: 3 } as any);
    frigateClient.getRawConfig.mockResolvedValueOnce('cameras: {}');
    frigateConfig.generateUpdatedConfig.mockReturnValueOnce('cameras: {}');
    frigateConfig.hasSameConfig.mockReturnValueOnce(true);
    const afterApplyConflict = await service.syncCamera(mockCamera.id, 2);
    expect(afterApplyConflict).toMatchObject({ success: false, errorCode: 'FRIGATE_SYNC_FAILED' });

    // Zones repo present + non-Error throw in saveConfig
    Object.assign(camerasRepository, {
      findZonesByCameraId: jest.fn().mockResolvedValue([
        {
          slug: 'z1',
          zoneType: 'RESTRICTED',
          polygon: [
            [0, 0],
            [1, 0],
            [0, 1],
          ],
          isEnabled: true,
        },
      ]),
    });
    camerasRepository.findFrigateSettingsByCameraId.mockResolvedValue({
      config_version: 2,
      managed_zone_slugs: ['stale_zone'],
    } as any);
    frigateClient.getRawConfig.mockResolvedValue('cameras: {}');
    frigateConfig.generateUpdatedConfig.mockReturnValue('cameras: {}');
    frigateConfig.hasSameConfig.mockReturnValue(false);
    frigateClient.saveConfig.mockRejectedValueOnce('raw-save-fail');
    const rawFail = await service.syncCamera(mockCamera.id);
    expect(rawFail).toMatchObject({
      success: false,
      errorMessage: 'Lỗi đồng bộ cấu hình Frigate',
    });

    // Sync succeeds with zones -> updates managed_zone_slugs
    (frigateClient.getRuntimeState as jest.Mock)
      .mockResolvedValueOnce({ rawConfig: 'cameras: {}', startedAt: 100 })
      .mockResolvedValue({ rawConfig: 'cameras: {}', startedAt: 200 });
    frigateClient.saveConfig.mockResolvedValueOnce(true);
    camerasRepository.updateFrigateSettings.mockResolvedValueOnce({ config_version: 2 } as any);
    const okWithZones = await service.syncCamera(mockCamera.id);
    expect(okWithZones.success).toBe(true);
    expect(camerasRepository.updateFrigateSettings).toHaveBeenLastCalledWith(
      mockCamera.id,
      expect.objectContaining({ managed_zone_slugs: ['z1'] }),
    );

    // isCameraReceivingFrames & waitForCameraFrames
    (frigateClient as any).isCameraReceivingFrames = jest
      .fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('offline'));
    await expect(service.isCameraReceivingFrames('cam_1')).resolves.toBe(true);
    await expect(service.isCameraReceivingFrames('cam_1')).resolves.toBe(false);

    jest.useFakeTimers();
    try {
      (frigateClient as any).isCameraReceivingFrames = jest
        .fn()
        .mockRejectedValueOnce(new Error('starting'))
        .mockResolvedValueOnce(true);
      const waitOk = service.waitForCameraFrames('cam_1');
      await jest.advanceTimersByTimeAsync(600);
      await expect(waitOk).resolves.toBe(true);

      (frigateClient as any).isCameraReceivingFrames = jest.fn().mockResolvedValue(false);
      const waitTimeout = service.waitForCameraFrames('cam_1');
      await jest.advanceTimersByTimeAsync(11_000);
      await expect(waitTimeout).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('FrigateClientService.probeCameraReceivingFrames', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.useRealTimers();
  });

  it('returns true on fps > 0, false on fps === 0, and null when Frigate errors or is unreachable', async () => {
    const client = new FrigateClientService({
      get: jest.fn((_key: string, fallback: string) => fallback),
    } as unknown as ConfigService);

    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ cameras: { cam_a: { camera_fps: 5 } } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ cameras: { cam_a: { camera_fps: 0 } } }),
      })
      .mockResolvedValueOnce({ ok: false, status: 503 })
      .mockRejectedValueOnce(new Error('ECONNREFUSED'))
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ cameras: { cam_a: { camera_fps: 4 } } }),
      }) as unknown as typeof fetch;

    await expect(client.probeCameraReceivingFrames('cam_a')).resolves.toBe(true);
    jest.advanceTimersByTime(2000);
    await expect(client.probeCameraReceivingFrames('cam_a')).resolves.toBe(false);
    jest.advanceTimersByTime(2000);
    await expect(client.probeCameraReceivingFrames('cam_a')).resolves.toBeNull();
    jest.advanceTimersByTime(2000);
    await expect(client.probeCameraReceivingFrames('cam_a')).resolves.toBeNull();
    jest.advanceTimersByTime(2000);
    await expect(client.isCameraReceivingFrames('cam_a')).resolves.toBe(true);
  });

  it('deduplicates concurrent /api/stats probes and reuses the cached snapshot within TTL', async () => {
    const client = new FrigateClientService({
      get: jest.fn((_key: string, fallback: string) => fallback),
    } as unknown as ConfigService);

    let resolveFetch!: (value: unknown) => void;
    const fetchMock = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const probes = Promise.all([
      client.probeCameraReceivingFrames('cam_a'),
      client.probeCameraReceivingFrames('cam_b'),
      client.probeCameraReceivingFrames('cam_missing'),
    ]);

    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch({
      ok: true,
      json: async () => ({
        cameras: {
          cam_a: { camera_fps: 5 },
          cam_b: { camera_fps: 0 },
        },
      }),
    });

    await expect(probes).resolves.toEqual([true, false, false]);

    // Subsequent probe within the 1500ms TTL reuses the cached snapshot without refetching.
    jest.advanceTimersByTime(500);
    await expect(client.probeCameraReceivingFrames('cam_a')).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After TTL expires, a fresh /api/stats request is issued.
    jest.advanceTimersByTime(1500);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ cameras: { cam_a: { camera_fps: 0 } } }),
    });
    await expect(client.probeCameraReceivingFrames('cam_a')).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
