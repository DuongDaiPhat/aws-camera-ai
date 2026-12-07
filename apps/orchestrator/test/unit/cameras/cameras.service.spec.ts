import fs from 'fs';
import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TOKEN_SERVICE, type TokenClaims } from '../../../src/auth/auth.types';
import { CamerasService } from '../../../src/cameras/cameras.service';
import { CamerasRepository } from '../../../src/cameras/cameras.repository';
import { STORAGE_SERVICE } from '../../../src/storage/storage.interface';
import { CameraSourcesService } from '../../../src/camera-sources/camera-sources.service';
import { FrigateSyncService } from '../../../src/frigate/frigate-sync.service';
import type { CameraAggregateRecord } from '../../../src/cameras/cameras.types';
import { FrigateDetectionTrackerService } from '../../../src/frigate/frigate-detection-tracker.service';
import { FrigateFrameBuffer } from '../../../src/frigate/frigate-frame-buffer';

describe('CamerasService & CameraConfigPortV1 (Slice CAM)', () => {
  let service: CamerasService;
  let repository: jest.Mocked<CamerasRepository>;
  let storageService: { getPresignedUrl: jest.Mock };
  let mockFrigateSyncService: {
    syncCamera: jest.Mock;
    waitForCameraFrames: jest.Mock;
    isCameraReceivingFrames: jest.Mock;
  };
  let mockDetectionTracker: {
    frames: FrigateFrameBuffer;
    getActiveDetections: jest.Mock;
    getActiveZones: jest.Mock;
    clearCamera: jest.Mock;
  };
  let mockCameraSourcesService: {
    startCameraSource: jest.Mock;
    stopCameraSource: jest.Mock;
    createBrowserSession: jest.Mock;
    revokeBrowserSession: jest.Mock;
    createBrowserReadSession: jest.Mock;
    markCameraOnline: jest.Mock;
    testRtspConnection: jest.Mock;
  };

  const mockCamera: CameraAggregateRecord = {
    id: 'c1111111-1111-1111-1111-111111111111',
    device_id: 'd1111111-1111-1111-1111-111111111111',
    name: 'Camera Cổng Chính',
    slug: 'camera_cong_chinh',
    rtsp_url: 'rtsp://admin:secret123@192.168.1.100:554/stream1',
    detect_width: 1280,
    detect_height: 720,
    fps: 5,
    timezone: 'Asia/Ho_Chi_Minh',
    is_enabled: true,
    detection_enabled: true,
    retention_days: 7,
    created_at: new Date('2026-03-01T00:00:00Z'),
    updated_at: new Date('2026-03-01T00:00:00Z'),
    source_id: 's1111111-1111-1111-1111-111111111111',
    source_type_val: 'RTSP',
    source_rtsp_url: 'rtsp://admin:secret123@192.168.1.100:554/stream1',
    source_video_key: null,
    source_video_name: null,
    source_video_loop: null,
    source_transport: 'TCP',
    source_status: 'ONLINE',
    source_error_code: null,
    source_error_msg: null,
    frigate_detect_width: 1280,
    frigate_detect_height: 720,
    frigate_detect_fps: 5,
    min_initialized_frames: 5,
    max_disappeared_frames: 25,
    person_min_score: 0.5,
    person_threshold: 0.7,
    person_min_area: 1500,
    snapshots_enabled: true,
    snapshot_bounding_box: true,
    recording_enabled: true,
    detection_retention_days: 7,
    config_version: 1,
    applied_version: 1,
    sync_status: 'SYNCED',
    sync_error_code: null,
    sync_error_message: null,
    zone_count: 2,
  };

  beforeEach(async () => {
    const mockRepo = {
      findAll: jest.fn(),
      findById: jest.fn(),
      findBySlug: jest.fn(),
      updateState: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
      findSourceByCameraId: jest.fn(),
      upsertSource: jest.fn(),
      findFrigateSettingsByCameraId: jest.fn(),
      updateFrigateSettings: jest.fn(),
      saveFrigateConfiguration: jest.fn(),
      bumpFrigateConfigVersion: jest.fn().mockResolvedValue(2),
      findLatestSnapshotKey: jest.fn(),
      findZonesByCameraId: jest.fn(),
      reopenFrigateSyncJob: jest.fn().mockResolvedValue(2),
      completeFrigateSyncJob: jest.fn().mockResolvedValue(undefined),
    };

    storageService = {
      getPresignedUrl: jest.fn(),
    };

    mockCameraSourcesService = {
      startCameraSource: jest.fn(),
      stopCameraSource: jest.fn(),
      createBrowserSession: jest.fn().mockReturnValue({
        publishUrl: `http://localhost:8889/${mockCamera.slug}/whip`,
        streamKey: mockCamera.slug,
        token: 'tok-uuid-12345',
        expiresAt: '2026-03-01T01:00:00.000Z',
      }),
      revokeBrowserSession: jest.fn(),
      createBrowserReadSession: jest.fn().mockReturnValue({
        streamUrl: `http://localhost:8889/${mockCamera.slug}/?token=viewer-token`,
        token: 'viewer-token',
        expiresAt: '2026-03-01T00:02:00.000Z',
      }),
      markCameraOnline: jest.fn(),
      testRtspConnection: jest.fn(),
    };

    mockFrigateSyncService = {
      waitForCameraFrames: jest.fn().mockResolvedValue(false),
      isCameraReceivingFrames: jest.fn().mockResolvedValue(false),
      syncCamera: jest.fn().mockImplementation(async (cameraId: string, version?: number) => ({
        success: true,
        cameraId,
        configVersion: version ?? 2,
        syncStatus: 'SYNCED',
      })),
    };

    mockDetectionTracker = {
      frames: new FrigateFrameBuffer(),
      getActiveDetections: jest.fn().mockReturnValue([]),
      getActiveZones: jest.fn().mockReturnValue([]),
      clearCamera: jest.fn(),
    };

    const mockConfigService = {
      get: jest.fn((key: string, defaultVal: unknown) => {
        if (key === 'MEDIAMTX_WEBRTC_URL') return 'http://localhost:8889';
        if (key === 'CAMERA_VIDEO_STORAGE_PATH') return './storage/videos';
        if (key === 'CAMERA_VIDEO_MAX_BYTES') return 524288000;
        return defaultVal;
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CamerasService,
        { provide: CamerasRepository, useValue: mockRepo },
        { provide: STORAGE_SERVICE, useValue: storageService },
        { provide: CameraSourcesService, useValue: mockCameraSourcesService },
        { provide: FrigateSyncService, useValue: mockFrigateSyncService },
        { provide: FrigateDetectionTrackerService, useValue: mockDetectionTracker },
        { provide: ConfigService, useValue: mockConfigService },
      ],
    }).compile();

    service = module.get<CamerasService>(CamerasService);
    repository = module.get(CamerasRepository);
  });

  it('returns fresh frame boxes at their measured size without waiting for event snapshots', async () => {
    repository.findById.mockResolvedValue(mockCamera);
    const now = Date.now();
    mockDetectionTracker.frames.accept(
      {
        camera: mockCamera.slug,
        frameTime: now / 1000,
        objects: [
          {
            id: 'live-person',
            label: 'person',
            score: 0.95,
            box: [128, 144, 512, 576],
            observedAt: now / 1000,
          },
        ],
      },
      now,
    );
    const result = await service.getCameraDebugStream(mockCamera.id);
    expect(result.detectionFrames).toEqual([
      {
        frameTime: now,
        detections: [
          expect.objectContaining({
            id: 'live-person',
            box: [0.2, 0.1, 0.8, 0.4],
            observedAt: now,
          }),
        ],
      },
    ]);
    expect(result.detections).toEqual([]);
  });

  describe('RTSP connection test', () => {
    it('chi cho ADMIN kiem tra va khong luu URL vao database', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      mockCameraSourcesService.testRtspConnection.mockResolvedValueOnce({
        success: true,
        message: 'Kết nối RTSP thành công.',
        latencyMs: 85,
      });

      const result = await service.testRtspConnection(
        mockCamera.id,
        { rtspUrl: 'rtsp://camera.local/live', transport: 'TCP' },
        'ADMIN',
      );

      expect(result.success).toBe(true);
      expect(mockCameraSourcesService.testRtspConnection).toHaveBeenCalledWith(
        'rtsp://camera.local/live',
        'TCP',
      );
      expect(repository.update).not.toHaveBeenCalled();
    });
  });

  describe('Camera source updates', () => {
    it('starts the saved RTSP URL for an enabled camera', async () => {
      const phoneUrl = 'rtsp://192.0.2.12:554/stream';
      repository.findById.mockResolvedValueOnce({ ...mockCamera, is_enabled: true });
      repository.findSourceByCameraId.mockResolvedValueOnce(null);
      repository.upsertSource.mockResolvedValueOnce({
        camera_id: mockCamera.id,
        source_type: 'RTSP',
        rtsp_url: phoneUrl,
        transport: 'TCP',
        status: 'NOT_CONFIGURED',
      } as Awaited<ReturnType<CamerasRepository['upsertSource']>>);
      await service.updateCameraSource(
        mockCamera.id,
        { sourceType: 'RTSP', rtspUrl: phoneUrl, transport: 'TCP' },
        'ADMIN',
      );
      expect(mockCameraSourcesService.startCameraSource).toHaveBeenCalledWith(
        mockCamera.id,
        mockCamera.slug,
        'RTSP',
        { rtspUrl: phoneUrl, transport: 'TCP' },
      );
    });

    it('khong restart Frigate khi khoi dong lai cung mot nguon browser webcam', async () => {
      const browserCamera: CameraAggregateRecord = {
        ...mockCamera,
        source_type_val: 'BROWSER_WEBCAM',
        source_rtsp_url: null,
        source_video_key: null,
        source_video_loop: true,
        source_transport: 'TCP',
        source_status: 'ONLINE',
      };
      const currentSource = {
        id: 's1111111-1111-1111-1111-111111111111',
        camera_id: mockCamera.id,
        source_type: 'BROWSER_WEBCAM' as const,
        rtsp_url: null,
        video_object_key: null,
        video_original_name: null,
        video_loop: true,
        transport: 'TCP' as const,
        input_format: null,
        webcam_device_label: null,
        status: 'ONLINE' as const,
        last_error_code: null,
        last_error_message: null,
        process_id: null,
        started_at: new Date('2026-03-01T00:00:00Z'),
        stopped_at: null,
        created_at: new Date('2026-03-01T00:00:00Z'),
        updated_at: new Date('2026-03-01T00:00:00Z'),
      };
      repository.findById.mockResolvedValueOnce(browserCamera);
      repository.findSourceByCameraId.mockResolvedValueOnce(currentSource);

      const result = await service.updateCameraSource(
        mockCamera.id,
        { sourceType: 'BROWSER_WEBCAM', videoLoop: true, transport: 'TCP' },
        'ADMIN',
      );

      expect(result.status).toBe('ONLINE');
      expect(repository.upsertSource).not.toHaveBeenCalled();
      expect(repository.bumpFrigateConfigVersion).not.toHaveBeenCalled();
      expect(mockFrigateSyncService.syncCamera).not.toHaveBeenCalled();
    });
  });

  describe('Frigate settings', () => {
    it('luu day du cau hinh, tang version va dong bo Frigate', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera).mockResolvedValueOnce({
        ...mockCamera,
        config_version: 2,
        sync_status: 'SYNCED',
        person_threshold: 0.8,
      });
      repository.update.mockResolvedValueOnce(mockCamera);
      repository.saveFrigateConfiguration.mockResolvedValueOnce({
        camera_id: mockCamera.id,
        detect_width: 1280,
        detect_height: 720,
        detect_fps: 5,
        min_initialized_frames: 5,
        max_disappeared_frames: 25,
        person_min_score: 0.5,
        person_threshold: 0.8,
        person_min_area: 1500,
        snapshots_enabled: true,
        snapshot_bounding_box: true,
        recording_enabled: true,
        detection_retention_days: 7,
        config_version: 2,
        applied_version: 1,
        sync_status: 'PENDING',
        sync_error_code: null,
        sync_error_message: null,
        updated_at: new Date(),
      });

      const result = await service.updateCamera(
        mockCamera.id,
        {
          detectionEnabled: true,
          detectWidth: 1280,
          detectHeight: 720,
          fps: 5,
          personThreshold: 0.8,
          recordingEnabled: true,
          detectionRetentionDays: 7,
        },
        'ADMIN',
      );

      expect(repository.saveFrigateConfiguration).toHaveBeenCalledWith(
        mockCamera.id,
        expect.objectContaining({ person_threshold: 0.8, recording_enabled: true }),
      );
      expect(mockFrigateSyncService.syncCamera).toHaveBeenCalledWith(mockCamera.id, 2);
      expect(result.frigateSettings.personThreshold).toBe(0.8);
    });
  });

  describe('CameraConfigPortV1: getCameraContext', () => {
    it('tra ve CameraContextV1 hop le khi camera ton tai', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);

      const context = await service.getCameraContext(mockCamera.id);

      expect(context).toEqual({
        schemaVersion: 1,
        cameraId: mockCamera.id,
        deviceId: mockCamera.device_id,
        slug: mockCamera.slug,
        name: mockCamera.name,
        timezone: mockCamera.timezone,
        detectWidth: 1280,
        detectHeight: 720,
        fps: 5,
        isEnabled: true,
        detectionEnabled: true,
        sourceType: 'RTSP',
        runtimeStatus: 'ONLINE',
        configVersion: 1,
      });
    });

    it('nem NotFoundException neu khong tim thay camera', async () => {
      repository.findById.mockResolvedValueOnce(null);

      await expect(service.getCameraContext('invalid-id')).rejects.toThrow(NotFoundException);
    });
  });

  describe('CameraConfigPortV1: getPreview', () => {
    it('tra ve presigned URL tu storage khi co snapshot trong event_media', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findLatestSnapshotKey.mockResolvedValueOnce('snapshots/camera-1.jpg');
      storageService.getPresignedUrl.mockResolvedValueOnce({
        url: 'https://s3.amazonaws.com/camerai-media/snapshots/camera-1.jpg?token=abc',
        expiresAt: new Date(),
      });

      const preview = await service.getPreview(mockCamera.id);

      expect(preview.url).toContain('https://s3.amazonaws.com');
      expect(preview.cameraId).toBe(mockCamera.id);
      expect(storageService.getPresignedUrl).toHaveBeenCalledWith('snapshots/camera-1.jpg', 900);
    });

    it('fallback ve dia chi placeholder Frigate khi chua co snapshot', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findLatestSnapshotKey.mockResolvedValueOnce(null);

      const preview = await service.getPreview(mockCamera.id);

      expect(preview.url).toBe(`http://localhost:5000/api/${mockCamera.slug}/latest.jpg`);
    });
  });

  describe('CameraConfigPortV1: applyConfiguration', () => {
    it('ap dung thanh cong va tra ve APPLIED khi version hop le', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findFrigateSettingsByCameraId.mockResolvedValueOnce({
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
        config_version: 1,
        applied_version: 1,
        sync_status: 'SYNCED',
        sync_error_code: null,
        sync_error_message: null,
        updated_at: new Date(),
      });
      repository.updateFrigateSettings.mockResolvedValueOnce({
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

      const result = await service.applyConfiguration({
        schemaVersion: 1,
        commandId: 'cmd-1',
        cameraId: mockCamera.id,
        expectedConfigVersion: 2,
        reason: 'CAMERA_CHANGED',
        requestedAt: new Date().toISOString(),
      });

      expect(result.status).toBe('APPLIED');
      expect(result.configVersion).toBe(2);
    });

    it('tra ve FAILED voi CONFIG_VERSION_CONFLICT neu expectedConfigVersion < currentVersion', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findFrigateSettingsByCameraId.mockResolvedValueOnce({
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
        config_version: 5,
        applied_version: 5,
        sync_status: 'SYNCED',
        sync_error_code: null,
        sync_error_message: null,
        updated_at: new Date(),
      });

      const result = await service.applyConfiguration({
        schemaVersion: 1,
        commandId: 'cmd-conflict',
        cameraId: mockCamera.id,
        expectedConfigVersion: 3,
        reason: 'ZONE_CHANGED',
        requestedAt: new Date().toISOString(),
      });

      expect(result.status).toBe('FAILED');
      expect(result.errorCode).toBe('CONFIG_VERSION_CONFLICT');
    });
  });

  describe('listCameras & Masking RTSP', () => {
    it('chuyen camera STARTING sang ONLINE khi Frigate da nhan frame', async () => {
      repository.findAll.mockResolvedValueOnce([{ ...mockCamera, source_status: 'STARTING' }]);
      mockFrigateSyncService.isCameraReceivingFrames.mockResolvedValueOnce(true);

      const res = await service.listCameras({}, 'ADMIN');

      expect(mockCameraSourcesService.markCameraOnline).toHaveBeenCalledWith(mockCamera.id);
      expect(res.data[0].runtimeStatus).toBe('ONLINE');
      expect(res.data[0].source.isPublishing).toBe(true);
    });

    it('che giau mat khau RTSP cho role ADMIN', async () => {
      repository.findAll.mockResolvedValueOnce([mockCamera]);

      const res = await service.listCameras({}, 'ADMIN');
      // ADMIN van duoc mask password rtsp://admin:***@host:port/path (NFR-09)
      expect(res.data[0].rtspUrl).toBe('rtsp://admin:***@192.168.1.100:554/stream1');
    });

    it('an hoan toan RTSP url (null) cho role VIEWER', async () => {
      repository.findAll.mockResolvedValueOnce([mockCamera]);

      const res = await service.listCameras({}, 'VIEWER');
      expect(res.data[0].rtspUrl).toBeNull();
      expect(res.data[0].source.displayName).not.toContain('admin:');
      expect(res.data[0].source.displayName).not.toContain('192.168.1.100');
    });
  });

  describe('updateCameraState', () => {
    it('chan quyen ghi doi voi VIEWER', async () => {
      await expect(service.updateCameraState(mockCamera.id, false, 'VIEWER')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('cho phep ADMIN bat/tat camera thanh cong', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera).mockResolvedValueOnce({
        ...mockCamera,
        is_enabled: false,
        source_status: 'STOPPED',
      });
      repository.updateState.mockResolvedValueOnce({
        ...mockCamera,
        is_enabled: false,
        source_status: 'STOPPED',
      });

      const res = await service.updateCameraState(mockCamera.id, false, 'ADMIN');
      expect(res.isEnabled).toBe(false);
      expect(res.runtimeStatus).toBe('DISABLED');
      expect(repository.updateState).toHaveBeenCalledWith(mockCamera.id, false);
    });

    it('chan chuyen trang thai neu dang transitioning', async () => {
      repository.findById.mockResolvedValue(mockCamera);
      repository.updateState.mockImplementation(
        () => new Promise((resolve) => setTimeout(() => resolve(mockCamera), 50)),
      );

      const p1 = service.updateCameraState(mockCamera.id, false, 'ADMIN');
      await expect(service.updateCameraState(mockCamera.id, false, 'ADMIN')).rejects.toMatchObject({
        response: { error: { code: 'CAMERA_ALREADY_TRANSITIONING' } },
      });
      await p1;
    });
  });

  describe('Browser Session & Frigate Retry & Debug Stream', () => {
    it('createBrowserPublishSession tra ve WHIP endpoint kem token cho ADMIN', async () => {
      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_type_val: 'BROWSER_WEBCAM',
      });

      const session = await service.createBrowserPublishSession(mockCamera.id, 'ADMIN');
      expect(session.publishUrl).toBe(`http://localhost:8889/${mockCamera.slug}/whip`);
      expect(session.streamKey).toBe(mockCamera.slug);
      expect(session.token).toBe('tok-uuid-12345');
    });

    it('retries a pending webcam sync before issuing a WHIP session', async () => {
      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_type_val: 'BROWSER_WEBCAM',
        sync_status: 'PENDING',
        source_error_code: 'VIDEO_NOT_FOUND',
      });

      await service.createBrowserPublishSession(mockCamera.id, 'CAREGIVER');

      expect(repository.upsertSource).toHaveBeenCalledWith(mockCamera.id, { status: 'STARTING' });
      expect(mockFrigateSyncService.syncCamera).toHaveBeenCalledWith(mockCamera.id);
      expect(mockCameraSourcesService.createBrowserSession).toHaveBeenCalledWith(
        mockCamera.slug,
        mockCamera.id,
      );
    });

    it('reports the current sync failure without issuing a WHIP session', async () => {
      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_type_val: 'BROWSER_WEBCAM',
        sync_status: 'FAILED',
      });
      mockFrigateSyncService.syncCamera.mockResolvedValueOnce({
        success: false,
        errorCode: 'FRIGATE_SYNC_FAILED',
        errorMessage: 'Frigate chưa sẵn sàng.',
      });

      await expect(
        service.createBrowserPublishSession(mockCamera.id, 'CAREGIVER'),
      ).rejects.toMatchObject({
        response: { error: { code: 'FRIGATE_SYNC_FAILED', message: 'Frigate chưa sẵn sàng.' } },
      });
      expect(mockCameraSourcesService.createBrowserSession).not.toHaveBeenCalled();
    });

    it('does not show the previous video file error on a webcam', async () => {
      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_type_val: 'BROWSER_WEBCAM',
        source_error_code: 'VIDEO_NOT_FOUND',
        source_error_msg: 'Missing old video',
      });
      const result = await service.getCameraRuntimeStatus(mockCamera.id);
      expect(result.details).toMatchObject({ errorCode: null, errorMessage: null });
    });

    it('khong cap phien WHIP khi camera chua chon webcam hoac dang tat', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      await expect(
        service.createBrowserPublishSession(mockCamera.id, 'ADMIN'),
      ).rejects.toMatchObject({
        response: { error: { code: 'SOURCE_NOT_CONFIGURED' } },
      });

      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_type_val: 'BROWSER_WEBCAM',
        is_enabled: false,
      });
      await expect(
        service.createBrowserPublishSession(mockCamera.id, 'ADMIN'),
      ).rejects.toMatchObject({
        response: { error: { code: 'SOURCE_NOT_CONFIGURED' } },
      });
    });

    it('revokeBrowserPublishSession thu hoi session thanh cong', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      await service.revokeBrowserPublishSession(mockCamera.id, 'ADMIN');
      expect(repository.upsertSource).toHaveBeenCalledWith(mockCamera.id, { status: 'OFFLINE' });
    });

    it('getCameraRuntimeStatus tra ve trang thai runtime dung chuẩn', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);

      const status = await service.getCameraRuntimeStatus(mockCamera.id);
      expect(status.cameraId).toBe(mockCamera.id);
      expect(status.runtimeStatus).toBe('ONLINE');
      expect(status.isPublishing).toBe(true);
    });

    it('getCameraDebugStream tra ve thong tin debug stream', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findZonesByCameraId.mockResolvedValueOnce([
        {
          id: 'z1',
          cameraId: mockCamera.id,
          name: 'Vùng 1',
          slug: 'vung_1',
          zoneType: 'SAFE',
          polygon: [
            [0, 0],
            [1, 1],
          ],
          isEnabled: true,
        },
      ]);
      storageService.getPresignedUrl.mockResolvedValueOnce({
        url: 'http://minio/snapshot.jpg',
        expiresAt: new Date(),
      });
      mockDetectionTracker.getActiveDetections.mockReturnValueOnce([
        {
          id: 'track-1',
          label: 'person',
          confidence: 0.91,
          box: [128, 72, 384, 432],
          currentZones: ['vung_1'],
          updatedAt: Date.now(),
        },
      ]);
      mockDetectionTracker.getActiveZones.mockReturnValueOnce(['vung_1']);

      const debug = await service.getCameraDebugStream(mockCamera.id);
      expect(debug.cameraId).toBe(mockCamera.id);
      expect(debug.streamUrl).toBe(`http://localhost:8889/${mockCamera.slug}/?token=viewer-token`);
      expect(debug.detections).toEqual([
        {
          label: 'person',
          confidence: 0.91,
          box: [0.1, 0.125, 0.6, 0.275],
          footPoint: [0.2, 0.6],
        },
      ]);
      expect(debug.activeZones).toEqual(['vung_1']);
    });

    it('returns a read URL while the first snapshot is still loading', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      let finishSnapshot!: (key: string) => void;
      repository.findLatestSnapshotKey.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishSnapshot = resolve;
          }),
      );
      storageService.getPresignedUrl.mockResolvedValueOnce({
        url: 'http://minio/latest.jpg',
        expiresAt: new Date(),
      });
      const response = service.getCameraDebugStream(mockCamera.id);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const stillWaiting = Symbol('still waiting');
        const first = await Promise.race([response, Promise.resolve(stillWaiting)]);
        expect(first).toEqual(
          expect.objectContaining({ streamUrl: expect.any(String), snapshotUrl: null }),
        );
      } finally {
        finishSnapshot('latest.jpg');
        await response;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect((await service.getCameraDebugStream(mockCamera.id)).snapshotUrl).toBe(
        'http://minio/latest.jpg',
      );
    });

    it('drops stale in-flight background debug cache refresh if camera is disabled concurrently', async () => {
      const enabledCamera: CameraAggregateRecord = { ...mockCamera, is_enabled: true };
      const disabledCamera: CameraAggregateRecord = {
        ...mockCamera,
        is_enabled: false,
        source_status: 'OFFLINE',
      };
      const baseTime = 1_700_000_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseTime);

      try {
        mockDetectionTracker.frames.accept(
          {
            camera: mockCamera.slug,
            frameTime: baseTime / 1000,
            objects: [
              {
                id: 'live-person',
                label: 'person',
                score: 0.94,
                box: [128, 144, 512, 576],
                observedAt: baseTime / 1000,
              },
            ],
          },
          baseTime,
        );
        mockDetectionTracker.getActiveDetections.mockReturnValue([
          {
            id: 'track-1',
            label: 'person',
            confidence: 0.91,
            box: [128, 72, 384, 432],
            currentZones: ['vung_1'],
            updatedAt: baseTime,
          },
        ]);
        mockDetectionTracker.getActiveZones.mockReturnValue(['vung_1']);
        repository.findLatestSnapshotKey.mockResolvedValue(null);

        // 1. Prime cache while camera is enabled.
        repository.findById.mockResolvedValueOnce(enabledCamera);
        const initial = await service.getCameraDebugStream(mockCamera.id);
        expect(initial.detectionFrames).toHaveLength(1);
        expect(initial.detections).toHaveLength(1);

        // 2. Expire cache (15s later) so debug-stream starts a background refresh
        //    that reads stale is_enabled=true before completing.
        let resolveStaleRefresh!: (record: CameraAggregateRecord) => void;
        const staleRefreshPromise = new Promise<CameraAggregateRecord>((resolve) => {
          resolveStaleRefresh = resolve;
        });
        repository.findById.mockImplementationOnce(() => staleRefreshPromise);
        nowSpy.mockReturnValue(baseTime + 15_001);
        await service.getCameraDebugStream(mockCamera.id);

        // 3. Concurrently disable the camera while the background refresh is still in flight.
        repository.findById
          .mockResolvedValueOnce(enabledCamera)
          .mockResolvedValueOnce(disabledCamera);
        repository.updateState.mockResolvedValueOnce(disabledCamera);
        await service.updateCameraState(mockCamera.id, false, 'ADMIN');

        // 4. Stale background refresh finishes late with is_enabled=true.
        resolveStaleRefresh(enabledCamera);
        await new Promise<void>((resolve) => setImmediate(resolve));

        // 5. Next debug-stream call must NOT receive the stale enabled cache;
        //    it must read disabled state and return empty detections/frames/zones.
        repository.findById.mockResolvedValueOnce(disabledCamera);
        const afterDisable = await service.getCameraDebugStream(mockCamera.id);
        expect(afterDisable.detectionFrames).toEqual([]);
        expect(afterDisable.detections).toEqual([]);
        expect(afterDisable.activeZones).toEqual([]);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('drops stale in-flight debug refresh if camera is deleted concurrently', async () => {
      const enabledCamera: CameraAggregateRecord = { ...mockCamera, is_enabled: true };
      const baseTime = 1_700_000_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseTime);

      try {
        repository.findLatestSnapshotKey.mockResolvedValue(null);
        repository.findById.mockResolvedValueOnce(enabledCamera);
        await service.getCameraDebugStream(mockCamera.id);

        let resolveStaleRefresh!: (record: CameraAggregateRecord) => void;
        const staleRefreshPromise = new Promise<CameraAggregateRecord>((resolve) => {
          resolveStaleRefresh = resolve;
        });
        repository.findById.mockImplementationOnce(() => staleRefreshPromise);
        nowSpy.mockReturnValue(baseTime + 15_001);
        await service.getCameraDebugStream(mockCamera.id);

        repository.findById.mockResolvedValueOnce(enabledCamera);
        repository.delete.mockResolvedValueOnce(true);
        await service.deleteCamera(mockCamera.id, 'ADMIN');

        resolveStaleRefresh(enabledCamera);
        await new Promise<void>((resolve) => setImmediate(resolve));

        repository.findById.mockResolvedValueOnce(null);
        await expect(service.getCameraDebugStream(mockCamera.id)).rejects.toThrow(
          NotFoundException,
        );
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('retryFrigateSync goi frigateSyncService cho ADMIN', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      mockFrigateSyncService.syncCamera.mockResolvedValueOnce({
        success: true,
        cameraId: mockCamera.id,
        configVersion: 3,
        syncStatus: 'SYNCED',
      });

      const res = await service.retryFrigateSync(mockCamera.id, 'ADMIN');
      expect(res.syncStatus).toBe('SYNCED');
      expect(res.configVersion).toBe(3);
    });

    it('getCameraZones tra ve danh sach polygon zones cua camera', async () => {
      repository.findById.mockResolvedValueOnce(mockCamera);
      const mockZones = [
        {
          id: 'z1',
          cameraId: mockCamera.id,
          name: 'Khu vực bếp',
          slug: 'zone_bep',
          zoneType: 'RESTRICTED',
          polygon: [
            [0.1, 0.1],
            [0.9, 0.9],
          ],
          isEnabled: true,
        },
      ];
      repository.findZonesByCameraId.mockResolvedValueOnce(mockZones);

      const res = await service.getCameraZones(mockCamera.id);
      expect(res).toEqual(mockZones);
      expect(repository.findZonesByCameraId).toHaveBeenCalledWith(mockCamera.id);
    });
  });

  describe('ONLINE to OFFLINE runtime status reconciliation (BUG-08)', () => {
    let reconcileService: CamerasService;
    let probeCameraReceivingFrames: jest.Mock;
    let markCameraOffline: jest.Mock;
    let isSourceRunning: jest.Mock;
    let hasActiveBrowserSession: jest.Mock;

    beforeEach(async () => {
      probeCameraReceivingFrames = jest.fn();
      markCameraOffline = jest.fn().mockResolvedValue(undefined);
      isSourceRunning = jest.fn().mockReturnValue(true);
      hasActiveBrowserSession = jest.fn().mockReturnValue(true);

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          CamerasService,
          { provide: CamerasRepository, useValue: repository },
          { provide: STORAGE_SERVICE, useValue: storageService },
          {
            provide: CameraSourcesService,
            useValue: {
              ...mockCameraSourcesService,
              markCameraOffline,
              isSourceRunning,
              hasActiveBrowserSession,
            },
          },
          {
            provide: FrigateSyncService,
            useValue: {
              ...mockFrigateSyncService,
              probeCameraReceivingFrames,
            },
          },
          { provide: FrigateDetectionTrackerService, useValue: mockDetectionTracker },
          {
            provide: ConfigService,
            useValue: {
              get: jest.fn((key: string, defaultVal: unknown) => {
                if (key === 'CAMERA_OFFLINE_GRACE_MS') return 15_000;
                return defaultVal;
              }),
            },
          },
        ],
      }).compile();

      reconcileService = module.get(CamerasService);
    });

    it('immediately downgrades VIDEO_FILE camera from ONLINE to OFFLINE when runner is stopped and Frigate has 0 FPS', async () => {
      const deadVideoCam: CameraAggregateRecord = {
        ...mockCamera,
        source_type_val: 'VIDEO_FILE',
        source_status: 'ONLINE',
        source_started_at: new Date(Date.now() - 60_000),
      };
      repository.findAll.mockResolvedValueOnce([deadVideoCam]);
      probeCameraReceivingFrames.mockResolvedValueOnce(false);
      isSourceRunning.mockReturnValueOnce(false);

      const result = await reconcileService.listCameras({}, 'ADMIN');
      expect(markCameraOffline).toHaveBeenCalledWith(deadVideoCam.id);
      expect(result.data[0].runtimeStatus).toBe('OFFLINE');
    });

    it('immediately downgrades BROWSER_WEBCAM camera when no browser publish session is active and Frigate has 0 FPS', async () => {
      const deadWebcam: CameraAggregateRecord = {
        ...mockCamera,
        source_type_val: 'BROWSER_WEBCAM',
        source_status: 'ONLINE',
        source_started_at: new Date(Date.now() - 60_000),
      };
      repository.findAll.mockResolvedValueOnce([deadWebcam]);
      probeCameraReceivingFrames.mockResolvedValueOnce(false);
      hasActiveBrowserSession.mockReturnValueOnce(false);

      const result = await reconcileService.listCameras({}, 'ADMIN');
      expect(markCameraOffline).toHaveBeenCalledWith(deadWebcam.id);
      expect(result.data[0].runtimeStatus).toBe('OFFLINE');
    });

    it('downgrades RTSP camera only after sustained 0 FPS past CAMERA_OFFLINE_GRACE_MS', async () => {
      const baseTime = 1_750_000_000_000;
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(baseTime);
      const rtspCam: CameraAggregateRecord = {
        ...mockCamera,
        source_type_val: 'RTSP',
        source_status: 'ONLINE',
        source_started_at: new Date(baseTime - 60_000),
      };

      try {
        repository.findAll.mockResolvedValue([rtspCam]);
        probeCameraReceivingFrames.mockResolvedValue(false);

        const firstCheck = await reconcileService.listCameras({}, 'ADMIN');
        expect(firstCheck.data[0].runtimeStatus).toBe('ONLINE');
        expect(markCameraOffline).not.toHaveBeenCalled();

        nowSpy.mockReturnValue(baseTime + 10_000);
        const withinGrace = await reconcileService.listCameras({}, 'ADMIN');
        expect(withinGrace.data[0].runtimeStatus).toBe('ONLINE');
        expect(markCameraOffline).not.toHaveBeenCalled();

        nowSpy.mockReturnValue(baseTime + 15_000);
        const afterGrace = await reconcileService.listCameras({}, 'ADMIN');
        expect(afterGrace.data[0].runtimeStatus).toBe('OFFLINE');
        expect(markCameraOffline).toHaveBeenCalledWith(rtspCam.id);
      } finally {
        nowSpy.mockRestore();
      }
    });

    it('keeps ONLINE status during startup grace and when Frigate is unreachable', async () => {
      const freshlyStarted: CameraAggregateRecord = {
        ...mockCamera,
        source_type_val: 'VIDEO_FILE',
        source_status: 'ONLINE',
        source_started_at: new Date(Date.now() - 3_000),
      };
      repository.findAll.mockResolvedValueOnce([freshlyStarted]);
      probeCameraReceivingFrames.mockResolvedValueOnce(false);
      isSourceRunning.mockReturnValueOnce(false);

      const duringGrace = await reconcileService.listCameras({}, 'ADMIN');
      expect(duringGrace.data[0].runtimeStatus).toBe('ONLINE');
      expect(markCameraOffline).not.toHaveBeenCalled();

      const oldCam: CameraAggregateRecord = {
        ...mockCamera,
        source_started_at: new Date(Date.now() - 120_000),
      };
      repository.findAll.mockResolvedValueOnce([oldCam]);
      probeCameraReceivingFrames.mockResolvedValueOnce(null);

      const frigateDown = await reconcileService.listCameras({}, 'ADMIN');
      expect(frigateDown.data[0].runtimeStatus).toBe('ONLINE');
      expect(markCameraOffline).not.toHaveBeenCalled();

      // Unexpected DB failure while marking offline is logged and does not crash listCameras.
      const deadVideo: CameraAggregateRecord = {
        ...mockCamera,
        source_type_val: 'VIDEO_FILE',
        source_status: 'ONLINE',
        source_started_at: new Date(Date.now() - 120_000),
      };
      repository.findAll.mockResolvedValueOnce([deadVideo]);
      probeCameraReceivingFrames.mockResolvedValueOnce(false);
      isSourceRunning.mockReturnValueOnce(false);
      markCameraOffline.mockRejectedValueOnce(new Error('db transient'));

      const failedWrite = await reconcileService.listCameras({}, 'ADMIN');
      expect(failedWrite.data[0].runtimeStatus).toBe('ONLINE');
    });
  });

  describe('streamCameraDebug SSE (BUG-06)', () => {
    let sseService: CamerasService;
    let verifyAccessToken: jest.Mock;
    let checkCameraAccess: jest.Mock;

    beforeEach(async () => {
      verifyAccessToken = jest.fn();
      checkCameraAccess = jest.fn().mockResolvedValue('ALLOWED');
      Object.assign(repository, { checkCameraAccess });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          CamerasService,
          { provide: CamerasRepository, useValue: repository },
          { provide: STORAGE_SERVICE, useValue: storageService },
          { provide: CameraSourcesService, useValue: mockCameraSourcesService },
          { provide: FrigateSyncService, useValue: mockFrigateSyncService },
          { provide: FrigateDetectionTrackerService, useValue: mockDetectionTracker },
          { provide: ConfigService, useValue: { get: jest.fn((_k: string, d: unknown) => d) } },
          { provide: TOKEN_SERVICE, useValue: { verifyAccessToken } },
        ],
      }).compile();

      sseService = module.get(CamerasService);
    });

    it('rejects missing token with 401 and unauthorized user with 403', async () => {
      await expect(sseService.streamCameraDebug(mockCamera.id, undefined)).rejects.toThrow(
        UnauthorizedException,
      );

      verifyAccessToken.mockResolvedValueOnce({
        sub: 'other-user',
        role: 'CAREGIVER',
        email: 'other@example.test',
      } as TokenClaims);
      checkCameraAccess.mockResolvedValueOnce('FORBIDDEN');

      await expect(sseService.streamCameraDebug(mockCamera.id, 'valid-token')).rejects.toThrow(
        ForbiddenException,
      );

      verifyAccessToken.mockRejectedValueOnce(new Error('expired'));
      await expect(sseService.streamCameraDebug(mockCamera.id, 'expired-token')).rejects.toThrow(
        UnauthorizedException,
      );

      verifyAccessToken.mockRejectedValueOnce(new ForbiddenException('account disabled'));
      await expect(sseService.streamCameraDebug(mockCamera.id, 'disabled-token')).rejects.toThrow(
        ForbiddenException,
      );

      verifyAccessToken.mockResolvedValueOnce({
        sub: 'owner-user',
        role: 'CAREGIVER',
        email: 'owner@example.test',
      } as TokenClaims);
      checkCameraAccess.mockResolvedValueOnce('NOT_FOUND');
      await expect(sseService.streamCameraDebug(mockCamera.id, 'valid-token')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('completes the SSE stream cleanly if the camera disappears mid-stream', async () => {
      jest.useFakeTimers();
      try {
        verifyAccessToken.mockResolvedValue({
          sub: 'owner-user',
          role: 'CAREGIVER',
          email: 'owner@example.test',
        } as TokenClaims);
        checkCameraAccess.mockResolvedValue('ALLOWED');
        repository.findById.mockResolvedValue(mockCamera);
        repository.findLatestSnapshotKey.mockResolvedValue(null);

        const stream$ = await sseService.streamCameraDebug(mockCamera.id, 'valid-token', 250);
        const onComplete = jest.fn();
        jest
          .spyOn(sseService, 'getCameraDebugStream')
          .mockRejectedValueOnce(new NotFoundException('deleted'));

        const sub = stream$.subscribe({ complete: onComplete });
        await jest.advanceTimersByTimeAsync(250);
        expect(onComplete).toHaveBeenCalledTimes(1);
        sub.unsubscribe();
      } finally {
        jest.useRealTimers();
      }
    });

    it('emits initial frame immediately and skips duplicate idle ticks until change or heartbeat', async () => {
      jest.useFakeTimers();
      try {
        verifyAccessToken.mockResolvedValue({
          sub: 'owner-user',
          role: 'CAREGIVER',
          email: 'owner@example.test',
        } as TokenClaims);
        checkCameraAccess.mockResolvedValue('ALLOWED');
        repository.findById.mockResolvedValue(mockCamera);
        repository.findLatestSnapshotKey.mockResolvedValue(null);

        const stream$ = await sseService.streamCameraDebug(mockCamera.id, 'valid-token', 250);
        const received: Array<{ type?: string; data: unknown }> = [];
        const sub = stream$.subscribe((msg) => received.push({ type: msg.type, data: msg.data }));

        expect(received).toHaveLength(1);
        expect(received[0].type).toBe('debug.frame');

        // Unchanged ticks before 2000ms heartbeat produce zero extra SSE emissions.
        await jest.advanceTimersByTimeAsync(1_000);
        expect(received).toHaveLength(1);

        // Heartbeat at 2000ms emits once.
        await jest.advanceTimersByTimeAsync(1_000);
        expect(received).toHaveLength(2);

        // A new detection frame triggers an immediate emission on the next tick.
        const now = Date.now();
        mockDetectionTracker.frames.accept(
          {
            camera: mockCamera.slug,
            frameTime: now / 1000,
            objects: [
              {
                id: 'person-1',
                label: 'person',
                score: 0.9,
                box: [100, 100, 300, 400],
                observedAt: now / 1000,
              },
            ],
          },
          now,
        );
        await jest.advanceTimersByTimeAsync(250);
        expect(received).toHaveLength(3);

        sub.unsubscribe();
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('Additional coverage: CRUD, Video upload/delete, source transitions, and runtime edge cases', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('covers getCameraContext, getPreview fallback, applyConfiguration failures, and getCamera/delete/retry/zones 404s', async () => {
      repository.findById.mockResolvedValueOnce(null);
      await expect(service.getCameraContext('missing')).rejects.toThrow(NotFoundException);

      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        is_enabled: false,
        source_status: 'FAILED',
        config_version: null as unknown as number,
      });
      await expect(service.getCameraContext(mockCamera.id)).resolves.toMatchObject({
        runtimeStatus: 'DISABLED',
        configVersion: 1,
      });

      repository.findById.mockResolvedValueOnce(null);
      await expect(service.getPreview('missing')).rejects.toThrow(NotFoundException);

      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        detect_width: 0,
        detect_height: 0,
        updated_at: null as unknown as Date,
      });
      repository.findLatestSnapshotKey.mockResolvedValueOnce(null);
      const placeholderPreview = await service.getPreview(mockCamera.id);
      expect(placeholderPreview.url).toBe(
        `http://localhost:5000/api/${mockCamera.slug}/latest.jpg`,
      );
      expect(placeholderPreview.width).toBe(1280);
      expect(placeholderPreview.height).toBe(720);

      repository.findById.mockResolvedValueOnce(null);
      await expect(
        service.applyConfiguration({
          commandId: 'cmd-missing',
          schemaVersion: 1,
          cameraId: 'missing',
          reason: 'CAMERA_CHANGED',
          expectedConfigVersion: 1,
          requestedAt: new Date().toISOString(),
        }),
      ).resolves.toMatchObject({ status: 'FAILED', errorCode: 'CAMERA_NOT_FOUND' });

      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findFrigateSettingsByCameraId.mockResolvedValueOnce(null);
      mockFrigateSyncService.syncCamera.mockResolvedValueOnce({
        success: false,
        cameraId: mockCamera.id,
        configVersion: 1,
        syncStatus: 'FAILED',
      });
      await expect(
        service.applyConfiguration({
          commandId: 'cmd-fail',
          schemaVersion: 1,
          cameraId: mockCamera.id,
          reason: 'CAMERA_CHANGED',
          expectedConfigVersion: 2,
          requestedAt: new Date().toISOString(),
        }),
      ).resolves.toMatchObject({ status: 'FAILED', errorCode: 'FRIGATE_SYNC_FAILED' });

      repository.findById.mockResolvedValueOnce(null);
      await expect(service.getCamera('missing', 'ADMIN')).rejects.toThrow(NotFoundException);

      repository.findById.mockResolvedValueOnce(null);
      await expect(service.deleteCamera('missing', 'ADMIN')).rejects.toThrow(NotFoundException);

      repository.findById.mockResolvedValueOnce({ ...mockCamera, source_type_val: 'VIDEO_FILE' });
      await service.deleteCamera(mockCamera.id, 'ADMIN');
      expect(mockCameraSourcesService.stopCameraSource).not.toHaveBeenCalled();

      repository.findById.mockResolvedValueOnce(null);
      await expect(service.retryFrigateSync('missing', 'ADMIN')).rejects.toThrow(NotFoundException);

      repository.findById.mockResolvedValueOnce(mockCamera);
      mockFrigateSyncService.syncCamera.mockResolvedValueOnce({
        success: true,
        cameraId: mockCamera.id,
        configVersion: 4,
        syncStatus: 'SYNCED',
      });
      await expect(service.retryFrigateSync(mockCamera.id, 'ADMIN')).resolves.toMatchObject({
        syncStatus: 'SYNCED',
        configVersion: 4,
      });

      repository.findById.mockResolvedValueOnce(null);
      await expect(service.getCameraZones('missing')).rejects.toThrow(NotFoundException);
    });

    it('covers updateCameraState startup source validation, waitForCameraFrames true/false, and updateCamera paths', async () => {
      repository.findById.mockResolvedValueOnce(null);
      await expect(service.updateCameraState('missing', true, 'ADMIN')).rejects.toThrow(
        NotFoundException,
      );

      // Missing VIDEO_FILE key
      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_type_val: 'VIDEO_FILE',
        source_video_key: null,
      });
      await expect(service.updateCameraState(mockCamera.id, true, 'ADMIN')).rejects.toThrow(
        BadRequestException,
      );

      // Missing RTSP URL
      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_type_val: 'RTSP',
        rtsp_url: '',
        source_rtsp_url: null,
      });
      await expect(service.updateCameraState(mockCamera.id, true, 'ADMIN')).rejects.toThrow(
        BadRequestException,
      );

      // Enabling from disabled -> startCameraSource -> waitForCameraFrames = true -> markCameraOnline
      const markCameraFailed = jest.fn().mockResolvedValue(undefined);
      Object.assign(mockCameraSourcesService, { markCameraFailed });

      repository.findById
        .mockResolvedValueOnce({ ...mockCamera, is_enabled: false, source_status: 'STOPPED' })
        .mockResolvedValueOnce({ ...mockCamera, is_enabled: true, source_status: 'ONLINE' });
      mockFrigateSyncService.waitForCameraFrames.mockResolvedValueOnce(true);
      await service.updateCameraState(mockCamera.id, true, 'ADMIN');
      expect(mockCameraSourcesService.markCameraOnline).toHaveBeenCalledWith(mockCamera.id);

      // Enabling -> waitForCameraFrames = false -> markCameraFailed
      repository.findById
        .mockResolvedValueOnce({ ...mockCamera, is_enabled: false, source_status: 'STOPPED' })
        .mockResolvedValueOnce({ ...mockCamera, is_enabled: true, source_status: 'FAILED' });
      mockFrigateSyncService.waitForCameraFrames.mockResolvedValueOnce(false);
      await service.updateCameraState(mockCamera.id, true, 'ADMIN');
      expect(markCameraFailed).toHaveBeenCalledWith(
        mockCamera.id,
        'SOURCE_UNAVAILABLE',
        expect.any(String),
      );

      // updateCamera not found + name-only + rtspUrl-only (with sync error catch) + settings patch (with sync error catch)
      repository.findById.mockResolvedValueOnce(null);
      await expect(service.updateCamera('missing', { name: 'X' }, 'ADMIN')).rejects.toThrow(
        NotFoundException,
      );

      mockFrigateSyncService.syncCamera.mockClear();
      repository.findById.mockResolvedValue(mockCamera);
      repository.update.mockResolvedValue(mockCamera);
      await service.updateCamera(mockCamera.id, { name: 'Renamed' }, 'ADMIN');
      expect(mockFrigateSyncService.syncCamera).not.toHaveBeenCalled();

      mockFrigateSyncService.syncCamera.mockRejectedValueOnce(new Error('frigate unreachable'));
      await service.updateCamera(mockCamera.id, { rtspUrl: 'rtsp://cam/2' }, 'ADMIN');

      repository.saveFrigateConfiguration.mockResolvedValueOnce({
        ...mockCamera,
        config_version: 5,
      } as never);
      mockFrigateSyncService.syncCamera.mockRejectedValueOnce(new Error('sync err'));
      await service.updateCamera(mockCamera.id, { fps: 10 }, 'ADMIN');

      // Cover getCamera success, syncStatus fallback PENDING, refreshDebugSnapshot cache hit & error, and reconcile catch
      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        sync_status: 'UNKNOWN' as never,
      });
      await expect(service.getCamera(mockCamera.id, 'ADMIN')).resolves.toMatchObject({
        syncStatus: 'PENDING',
      });

      repository.findById
        .mockResolvedValueOnce({ ...mockCamera, is_enabled: false })
        .mockResolvedValueOnce(mockCamera);
      mockFrigateSyncService.syncCamera.mockRejectedValueOnce(new Error('state sync fail'));
      await service.updateCameraState(mockCamera.id, true, 'ADMIN');

      repository.findAll.mockResolvedValueOnce([{ ...mockCamera, source_status: 'STARTING' }]);
      mockFrigateSyncService.isCameraReceivingFrames.mockRejectedValueOnce(
        new Error('frigate down'),
      );
      await service.listCameras({}, 'ADMIN');
    });

    it('covers getCameraSource, updateCameraSource no-op/switch/start, testRtspConnection, start/stopCameraSource, and runtimeStatus', async () => {
      repository.findById.mockResolvedValueOnce(null);
      await expect(service.getCameraSource('missing', 'ADMIN')).rejects.toThrow(NotFoundException);

      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findSourceByCameraId.mockResolvedValueOnce(null);
      repository.upsertSource.mockResolvedValueOnce({
        id: 'src-1',
        camera_id: mockCamera.id,
        source_type: 'RTSP',
        rtsp_url: mockCamera.rtsp_url,
        video_object_key: null,
        video_original_name: null,
        video_loop: true,
        transport: 'TCP',
        input_format: null,
        webcam_device_label: null,
        status: 'STARTING',
        process_id: null,
        last_error_code: null,
        last_error_message: null,
        started_at: null,
        stopped_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      });
      await expect(service.getCameraSource(mockCamera.id, 'VIEWER')).resolves.toMatchObject({
        rtspUrl: null,
        status: 'STARTING',
      });

      // updateCameraSource: not found + unchanged config early return + switch RTSP + sync catch
      repository.findById.mockResolvedValueOnce(null);
      await expect(
        service.updateCameraSource('missing', { sourceType: 'RTSP' }, 'ADMIN'),
      ).rejects.toThrow(NotFoundException);

      const currentSource = {
        id: 'src-1',
        camera_id: mockCamera.id,
        source_type: 'RTSP' as const,
        rtsp_url: 'rtsp://u:p@cam/1',
        video_object_key: null,
        video_original_name: null,
        video_loop: true,
        transport: 'TCP' as const,
        input_format: null,
        webcam_device_label: null,
        status: 'ONLINE' as const,
        process_id: null,
        last_error_code: null,
        last_error_message: null,
        started_at: new Date(),
        stopped_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      };
      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findSourceByCameraId.mockResolvedValueOnce(currentSource);
      await service.updateCameraSource(
        mockCamera.id,
        { sourceType: 'RTSP', rtspUrl: 'rtsp://u:p@cam/1', transport: 'TCP' },
        'ADMIN',
      );
      expect(mockCameraSourcesService.stopCameraSource).not.toHaveBeenCalled();

      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findSourceByCameraId.mockResolvedValueOnce(currentSource);
      repository.upsertSource.mockResolvedValueOnce({
        ...currentSource,
        rtsp_url: 'rtsp://u:p@cam/2',
      });
      mockFrigateSyncService.syncCamera.mockRejectedValueOnce(new Error('sync err'));
      await service.updateCameraSource(
        mockCamera.id,
        { sourceType: 'RTSP', rtspUrl: 'rtsp://u:p@cam/2', transport: 'UDP' },
        'ADMIN',
      );
      expect(mockCameraSourcesService.stopCameraSource).toHaveBeenCalledWith(mockCamera.id);
      expect(mockCameraSourcesService.startCameraSource).toHaveBeenCalled();

      // testRtspConnection not found + valid
      repository.findById.mockResolvedValueOnce(null);
      await expect(
        service.testRtspConnection(
          'missing',
          { rtspUrl: 'rtsp://cam/1', transport: 'TCP' },
          'ADMIN',
        ),
      ).rejects.toThrow(NotFoundException);

      repository.findById.mockResolvedValueOnce(mockCamera);
      mockCameraSourcesService.testRtspConnection.mockResolvedValueOnce({
        success: true,
        message: 'ok',
        latencyMs: 10,
      });
      await expect(
        service.testRtspConnection(
          mockCamera.id,
          { rtspUrl: 'rtsp://cam/1', transport: 'TCP' },
          'ADMIN',
        ),
      ).resolves.toMatchObject({ success: true });

      // createBrowserPublishSession & revokeBrowserPublishSession 404 + fallback error fields
      repository.findById.mockResolvedValueOnce(null);
      await expect(service.createBrowserPublishSession('missing', 'ADMIN')).rejects.toThrow(
        NotFoundException,
      );
      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_type_val: 'BROWSER_WEBCAM',
        sync_status: 'PENDING',
      });
      mockFrigateSyncService.syncCamera.mockResolvedValueOnce({ success: false });
      await expect(service.createBrowserPublishSession(mockCamera.id, 'ADMIN')).rejects.toThrow(
        ServiceUnavailableException,
      );

      repository.findById.mockResolvedValueOnce(null);
      await expect(service.revokeBrowserPublishSession('missing', 'ADMIN')).rejects.toThrow(
        NotFoundException,
      );

      // getCameraRuntimeStatus not found + FAILED status
      repository.findById.mockResolvedValueOnce(null);
      await expect(service.getCameraRuntimeStatus('missing')).rejects.toThrow(NotFoundException);

      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_type_val: 'VIDEO_FILE',
        source_status: 'FAILED',
        source_video_name: 'clip.mp4',
        source_error_code: 'E_FAIL',
        source_error_msg: 'rtsp://admin:pw@cam/1 failed',
      });
      await expect(service.getCameraRuntimeStatus(mockCamera.id)).resolves.toMatchObject({
        runtimeStatus: 'FAILED',
        details: { errorCode: 'E_FAIL', errorMessage: 'rtsp://***:***@cam/1 failed' },
      });

      // startCameraSource / stopCameraSource branches
      repository.findById.mockResolvedValueOnce(null);
      await expect(service.startCameraSource('missing', 'ADMIN')).rejects.toThrow(
        NotFoundException,
      );

      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findSourceByCameraId.mockResolvedValueOnce(null);
      await expect(service.startCameraSource(mockCamera.id, 'ADMIN')).rejects.toThrow(
        NotFoundException,
      );

      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findSourceByCameraId.mockResolvedValueOnce({
        ...currentSource,
        source_type: 'VIDEO_FILE',
        video_object_key: null,
      });
      await expect(service.startCameraSource(mockCamera.id, 'ADMIN')).rejects.toThrow(
        BadRequestException,
      );

      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findSourceByCameraId.mockResolvedValueOnce({
        ...currentSource,
        source_type: 'RTSP',
        rtsp_url: null,
      });
      await expect(service.startCameraSource(mockCamera.id, 'ADMIN')).rejects.toThrow(
        BadRequestException,
      );

      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findSourceByCameraId.mockResolvedValue(currentSource);
      mockFrigateSyncService.syncCamera.mockRejectedValueOnce(new Error('start sync err'));
      await expect(service.startCameraSource(mockCamera.id, 'ADMIN')).resolves.toMatchObject({
        sourceType: 'RTSP',
      });

      repository.findById.mockResolvedValueOnce(null);
      await expect(service.stopCameraSource('missing', 'ADMIN')).rejects.toThrow(NotFoundException);

      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findSourceByCameraId.mockResolvedValueOnce(null);
      await expect(service.stopCameraSource(mockCamera.id, 'ADMIN')).rejects.toThrow(
        NotFoundException,
      );

      repository.findById.mockResolvedValueOnce(mockCamera);
      repository.findSourceByCameraId.mockResolvedValueOnce(currentSource);
      await expect(service.stopCameraSource(mockCamera.id, 'ADMIN')).resolves.toMatchObject({
        cameraId: mockCamera.id,
      });
    });

    it('covers uploadCameraVideo validations/cleanup/replace and deleteCameraVideo disk cleanup', async () => {
      repository.findById.mockResolvedValueOnce(null);
      await expect(
        service.uploadCameraVideo('missing', {
          originalname: 'v.mp4',
          buffer: Buffer.from('a'),
          size: 1,
        }),
      ).rejects.toThrow(NotFoundException);

      // Missing file, oversized, invalid ext
      repository.findById.mockResolvedValue(mockCamera);
      await expect(service.uploadCameraVideo(mockCamera.id, undefined as never)).rejects.toThrow(
        BadRequestException,
      );
      await expect(
        service.uploadCameraVideo(mockCamera.id, {
          originalname: 'big.mp4',
          buffer: Buffer.from('x'),
          size: 600_000_000,
        }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        service.uploadCameraVideo(mockCamera.id, {
          originalname: 'clip.avi',
          buffer: Buffer.from('x'),
          size: 10,
        }),
      ).rejects.toThrow(BadRequestException);

      // Mock fs cleanly for upload + DB error unlink + replace old video + deleteCameraVideo
      jest.spyOn(fs, 'existsSync').mockReturnValueOnce(false).mockReturnValue(true);
      const mkdirSpy = jest.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
      const writeSpy = jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);
      const unlinkAsyncSpy = jest.spyOn(fs.promises, 'unlink').mockResolvedValue(undefined);
      const unlinkSyncSpy = jest.spyOn(fs, 'unlinkSync').mockImplementation(() => {
        throw new Error('unlink ignored');
      });

      // DB upsert failure triggers rollback unlink of uploaded file
      repository.upsertSource.mockRejectedValueOnce(new Error('upsert fail'));
      await expect(
        service.uploadCameraVideo(mockCamera.id, {
          originalname: 'demo.mp4',
          buffer: Buffer.from('mp4'),
          size: 3,
        }),
      ).rejects.toThrow('upsert fail');
      expect(mkdirSpy).toHaveBeenCalled();
      expect(writeSpy).toHaveBeenCalled();
      expect(unlinkAsyncSpy).toHaveBeenCalled();

      // Successful upload replaces old video and handles enabled sync catch
      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_video_key: 'old.mp4',
      });
      const updatedSource = {
        id: 'src-v',
        camera_id: mockCamera.id,
        source_type: 'VIDEO_FILE' as const,
        rtsp_url: null,
        video_object_key: 'new.mp4',
        video_original_name: 'new.mkv',
        video_loop: false,
        transport: 'TCP' as const,
        input_format: null,
        webcam_device_label: null,
        status: 'STARTING' as const,
        process_id: null,
        last_error_code: null,
        last_error_message: null,
        started_at: null,
        stopped_at: null,
        created_at: new Date(),
        updated_at: new Date(),
      };
      repository.upsertSource.mockResolvedValueOnce(updatedSource);
      repository.findSourceByCameraId.mockResolvedValueOnce(null);
      mockFrigateSyncService.syncCamera.mockRejectedValueOnce(new Error('sync err'));

      await expect(
        service.uploadCameraVideo(
          mockCamera.id,
          { originalname: 'new.mkv', buffer: Buffer.from('mkv'), size: 3 },
          false,
          'ADMIN',
        ),
      ).resolves.toMatchObject({ sourceType: 'VIDEO_FILE', videoOriginalName: 'new.mkv' });
      expect(unlinkAsyncSpy).toHaveBeenCalledTimes(2);

      // Disabled camera upload sets OFFLINE without starting source runner
      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        is_enabled: false,
        source_video_key: null,
      });
      repository.upsertSource.mockResolvedValueOnce({ ...updatedSource, status: 'OFFLINE' });
      repository.findSourceByCameraId.mockResolvedValueOnce(updatedSource);
      await service.uploadCameraVideo(
        mockCamera.id,
        { originalname: 'idle.mp4', buffer: Buffer.from('a'), size: 1 },
        true,
        'ADMIN',
      );

      // deleteCameraVideo not found + success with unlinkSync throw ignored + sync error catch
      repository.findById.mockResolvedValueOnce(null);
      await expect(service.deleteCameraVideo('missing', 'ADMIN')).rejects.toThrow(
        NotFoundException,
      );

      repository.findById.mockResolvedValueOnce({
        ...mockCamera,
        source_video_key: 'old.mp4',
      });
      repository.upsertSource.mockResolvedValueOnce(updatedSource);
      mockFrigateSyncService.syncCamera.mockRejectedValueOnce(new Error('delete sync err'));
      await service.deleteCameraVideo(mockCamera.id, 'ADMIN');
      expect(unlinkSyncSpy).toHaveBeenCalled();
    });

    it('rejects empty MP4 uploads with VIDEO_EMPTY before touching storage or repository', async () => {
      repository.findById.mockResolvedValue(mockCamera);
      const writeSpy = jest.spyOn(fs.promises, 'writeFile').mockResolvedValue(undefined);

      await expect(
        service.uploadCameraVideo(mockCamera.id, {
          originalname: 'empty.mp4',
          buffer: Buffer.alloc(0),
          size: 0,
        }),
      ).rejects.toMatchObject({
        response: {
          error: {
            code: 'VIDEO_EMPTY',
            message: 'File video nguồn phát đang rỗng (0 byte).',
          },
        },
      });

      await expect(
        service.uploadCameraVideo(mockCamera.id, {
          originalname: 'zero-size.mp4',
          buffer: Buffer.from('non-empty'),
          size: 0,
        }),
      ).rejects.toMatchObject({
        response: { error: { code: 'VIDEO_EMPTY' } },
      });

      await expect(
        service.uploadCameraVideo(mockCamera.id, {
          originalname: 'empty-buffer.mp4',
          buffer: Buffer.alloc(0),
          size: 12,
        }),
      ).rejects.toMatchObject({
        response: { error: { code: 'VIDEO_EMPTY' } },
      });

      expect(writeSpy).not.toHaveBeenCalled();
      expect(repository.upsertSource).not.toHaveBeenCalled();
    });
  });
});
