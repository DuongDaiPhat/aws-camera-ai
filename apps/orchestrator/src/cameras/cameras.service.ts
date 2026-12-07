import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  MessageEvent,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Observable } from 'rxjs';
import { randomUUID } from 'crypto';
import path from 'path';
import fs from 'fs';

import { readNonEmptyConfigString, readPositiveConfigNumber } from '../config/env-config';
import { IStorageService, STORAGE_SERVICE } from '../storage/storage.interface';
import { CamerasRepository } from './cameras.repository';
import type {
  CameraAggregateRecord,
  CameraDebugStream,
  CameraDto,
  CameraFrigateSyncInfo,
  CameraRuntimeStatus,
  CameraRuntimeStatusResponse,
  CameraSourceDetail,
  CameraSourceInfo,
  CameraSourceRecord,
  UploadedVideoFile,
} from './cameras.types';
import type { BrowserSessionResult } from '../camera-sources/media-mtx.service';
import {
  TOKEN_SERVICE,
  type TokenClaims,
  type TokenService,
  type UserRole,
} from '../auth/auth.types';
import { isSystemAdmin } from '../auth/system-admin';
import type {
  ApplyFrigateConfigCommandV1,
  ApplyFrigateConfigResultV1,
  CameraConfigPortV1,
  CameraContextV1,
  CameraPreviewV1,
} from '../contracts/vertical-slice.ports';
import type { ListCamerasQueryDto } from './dto/list-cameras-query.dto';
import type { UpdateCameraDto } from './dto/update-camera.dto';
import type { UpdateCameraSourceDto } from './dto/update-camera-source.dto';
import type { TestRtspSourceDto } from './dto/test-rtsp-source.dto';
import type { RtspConnectionTestResult } from '../camera-sources/rtsp-source-tester.service';

import { CameraSourcesService } from '../camera-sources/camera-sources.service';
import { FrigateSyncService, type FrigateSyncResult } from '../frigate/frigate-sync.service';
import { FrigateDetectionTrackerService } from '../frigate/frigate-detection-tracker.service';

const DEFAULT_PREVIEW_WIDTH = 1280;
const DEFAULT_PREVIEW_HEIGHT = 720;
const PRESIGNED_URL_TTL_SECONDS = 900;
const DEBUG_SSE_DEFAULT_INTERVAL_MS = 250;
const DEBUG_SSE_MIN_INTERVAL_MS = 125;
const DEBUG_SSE_MAX_INTERVAL_MS = 5_000;
const DEBUG_SSE_HEARTBEAT_MS = 2_000;
const DEFAULT_CAMERA_OFFLINE_GRACE_MS = 15_000;

function valueOr<T>(value: T | null | undefined, fallback: T): T {
  return value ?? fallback;
}

@Injectable()
export class CamerasService implements CameraConfigPortV1 {
  private readonly logger = new Logger(CamerasService.name);
  private readonly transitioningCameras = new Set<string>();
  private readonly debugCameraCache = new Map<
    string,
    { camera: CameraAggregateRecord; expiresAt: number }
  >();
  private readonly debugSnapshotCache = new Map<
    string,
    { url: string | null; key: string | null; expiresAt: number }
  >();
  private readonly debugRefreshInFlight = new Map<string, number>();
  private readonly debugCacheGeneration = new Map<string, number>();
  private readonly staleOnlineSince = new Map<string, number>();

  constructor(
    private readonly camerasRepository: CamerasRepository,
    @Inject(STORAGE_SERVICE) private readonly storageService: IStorageService,
    private readonly cameraSourcesService: CameraSourcesService,
    private readonly frigateSyncService: FrigateSyncService,
    private readonly detectionTracker: FrigateDetectionTrackerService,
    private readonly configService: ConfigService,
    @Optional() @Inject(TOKEN_SERVICE) private readonly tokenService?: TokenService,
  ) {}

  // -------------------------------------------------------------------
  // Triển khai CameraConfigPortV1 (bàn giao cho Thành viên C - US-12 Zone)
  // -------------------------------------------------------------------

  async getCameraContext(cameraId: string): Promise<CameraContextV1> {
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    return {
      schemaVersion: 1,
      cameraId: camera.id,
      deviceId: camera.device_id,
      slug: camera.slug,
      name: camera.name,
      timezone: camera.timezone,
      detectWidth: camera.detect_width,
      detectHeight: camera.detect_height,
      fps: camera.fps,
      isEnabled: camera.is_enabled,
      detectionEnabled: camera.detection_enabled,
      sourceType: camera.source_type_val ?? 'RTSP',
      runtimeStatus: this.calculateRuntimeStatus(camera.is_enabled, camera.source_status),
      configVersion: camera.config_version ?? 1,
    };
  }

  async getPreview(cameraId: string): Promise<CameraPreviewV1> {
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    const latestSnapshotKey = await this.camerasRepository.findLatestSnapshotKey(cameraId);
    let previewUrl: string;

    if (latestSnapshotKey) {
      const presigned = await this.storageService.getPresignedUrl(
        latestSnapshotKey,
        PRESIGNED_URL_TTL_SECONDS,
      );
      previewUrl = presigned.url;
    } else {
      // Khi camera chưa có snapshot thật, trả placeholder URL an toàn
      previewUrl = `http://localhost:5000/api/${camera.slug}/latest.jpg`;
    }

    const expiresAt = new Date(Date.now() + PRESIGNED_URL_TTL_SECONDS * 1000).toISOString();

    return {
      url: previewUrl,
      expiresAt,
      cameraId: camera.id,
      width: camera.detect_width || DEFAULT_PREVIEW_WIDTH,
      height: camera.detect_height || DEFAULT_PREVIEW_HEIGHT,
      capturedAt: camera.updated_at ? camera.updated_at.toISOString() : new Date().toISOString(),
    };
  }

  async applyConfiguration(
    command: ApplyFrigateConfigCommandV1,
  ): Promise<ApplyFrigateConfigResultV1> {
    this.logger.log(
      `Đồng bộ cấu hình Frigate cho camera ${command.cameraId}, lý do: ${command.reason}, version kỳ vọng: ${command.expectedConfigVersion}`,
    );

    const camera = await this.camerasRepository.findById(command.cameraId);
    if (!camera) {
      return {
        cameraId: command.cameraId,
        configVersion: command.expectedConfigVersion,
        status: 'FAILED',
        appliedAt: null,
        errorCode: 'CAMERA_NOT_FOUND',
      };
    }

    const currentSettings = await this.camerasRepository.findFrigateSettingsByCameraId(
      command.cameraId,
    );
    const currentVersion = currentSettings?.config_version ?? 1;

    // Version conflict check
    if (command.expectedConfigVersion < currentVersion) {
      this.logger.warn(
        `Xung đột version cấu hình camera ${command.cameraId}: kỳ vọng ${command.expectedConfigVersion} < hiện tại ${currentVersion}`,
      );
      return {
        cameraId: command.cameraId,
        configVersion: currentVersion,
        status: 'FAILED',
        appliedAt: null,
        errorCode: 'CONFIG_VERSION_CONFLICT',
      };
    }

    const syncResult = await this.frigateSyncService.syncCamera(
      command.cameraId,
      command.expectedConfigVersion,
    );

    if (syncResult.success) {
      return {
        cameraId: command.cameraId,
        configVersion: syncResult.configVersion,
        status: 'APPLIED',
        appliedAt: new Date().toISOString(),
        errorCode: null,
      };
    }

    return {
      cameraId: command.cameraId,
      configVersion: syncResult.configVersion,
      status: 'FAILED',
      appliedAt: null,
      errorCode: syncResult.errorCode ?? 'FRIGATE_SYNC_FAILED',
    };
  }

  // -------------------------------------------------------------------
  // Các hàm nghiệp vụ REST API
  // -------------------------------------------------------------------

  async listCameras(
    query: ListCamerasQueryDto,
    role: UserRole,
    ownerUserId?: string,
  ): Promise<{ data: CameraDto[] }> {
    const records = await this.camerasRepository.findAll(
      ownerUserId ? { ...query, ownerUserId } : query,
    );
    const reconciledRecords = await Promise.all(
      records.map((record) => this.reconcileRuntimeStatus(record)),
    );
    const data = reconciledRecords.map((r) => this.mapToCameraDto(r, role));
    return { data };
  }

  async getCamera(id: string, role: UserRole): Promise<CameraDto> {
    const record = await this.camerasRepository.findById(id);
    if (!record) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${id}` },
      });
    }
    return this.mapToCameraDto(await this.reconcileRuntimeStatus(record), role);
  }

  async updateCameraState(id: string, isEnabled: boolean, role: UserRole): Promise<CameraDto> {
    this.assertAdmin(role);

    if (this.transitioningCameras.has(id)) {
      throw new ConflictException({
        error: {
          code: 'CAMERA_ALREADY_TRANSITIONING',
          message: 'Camera đang trong quá trình chuyển trạng thái, vui lòng thử lại sau.',
        },
      });
    }

    this.transitioningCameras.add(id);
    try {
      const existing = await this.camerasRepository.findById(id);
      if (!existing) {
        throw new NotFoundException({
          error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${id}` },
        });
      }

      if (isEnabled) {
        this.assertValidSourceForStartup(existing);
      }

      const isStateChanged = existing.is_enabled !== isEnabled;
      if (isStateChanged) {
        await this.camerasRepository.updateState(id, isEnabled);
        this.invalidateDebugCache(id);
        await this.camerasRepository.bumpFrigateConfigVersion(id);
      }

      if (isEnabled && isStateChanged) {
        await this.cameraSourcesService.startCameraSource(
          id,
          existing.slug,
          existing.source_type_val ?? 'RTSP',
          {
            videoKey: existing.source_video_key,
            loop: existing.source_video_loop ?? true,
            rtspUrl: existing.source_rtsp_url ?? existing.rtsp_url,
            transport: existing.source_transport,
          },
        );
      }

      let syncResult: FrigateSyncResult | null = null;
      if (isStateChanged) {
        syncResult = await this.frigateSyncService.syncCamera(id).catch((err) => {
          this.logger.warn(`Đồng bộ Frigate khi updateCameraState cho camera ${id} thất bại:`, err);
          return null;
        });
      }

      if (
        isEnabled &&
        isStateChanged &&
        syncResult?.success &&
        existing.source_type_val !== 'BROWSER_WEBCAM'
      ) {
        if (await this.frigateSyncService.waitForCameraFrames(existing.slug)) {
          await this.cameraSourcesService.markCameraOnline(id);
        } else {
          await this.cameraSourcesService.markCameraFailed(
            id,
            'SOURCE_UNAVAILABLE',
            'Frigate chưa nhận được frame từ nguồn camera trong thời gian chờ.',
          );
        }
      }
      if (!isEnabled && isStateChanged) {
        await this.cameraSourcesService.stopCameraSource(id);
        this.detectionTracker.clearCamera(existing.slug);
      }

      this.logger.log(
        `Camera ${existing.slug} (${id}) đã chuyển trạng thái isEnabled = ${isEnabled}`,
      );
      this.invalidateDebugCache(id);
      const refreshed = await this.camerasRepository.findById(id);
      return this.mapToCameraDto(refreshed ?? existing, role);
    } finally {
      this.transitioningCameras.delete(id);
    }
  }

  private assertValidSourceForStartup(existing: CameraAggregateRecord): void {
    if (existing.source_type_val === 'VIDEO_FILE' && !existing.source_video_key) {
      throw new BadRequestException({
        error: {
          code: 'SOURCE_NOT_CONFIGURED',
          message: 'Chưa tải lên file video nguồn phát cho camera này.',
        },
      });
    }
    if (existing.source_type_val === 'RTSP' && !existing.rtsp_url && !existing.source_rtsp_url) {
      throw new BadRequestException({
        error: {
          code: 'SOURCE_NOT_CONFIGURED',
          message: 'Chưa cấu hình URL RTSP cho camera này.',
        },
      });
    }
  }

  async updateCamera(id: string, dto: UpdateCameraDto, role: UserRole): Promise<CameraDto> {
    this.assertAdmin(role);
    const existing = await this.camerasRepository.findById(id);
    if (!existing) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${id}` },
      });
    }

    const updated = await this.camerasRepository.update(id, {
      name: dto.name,
      rtsp_url: dto.rtspUrl,
      fps: dto.fps,
      detect_width: dto.detectWidth,
      detect_height: dto.detectHeight,
      is_enabled: dto.isEnabled,
      detection_enabled: dto.detectionEnabled,
      retention_days: dto.retentionDays,
    });
    this.invalidateDebugCache(id);

    await this.syncUpdatedCamera(id, dto);
    this.invalidateDebugCache(id);

    const refreshed = await this.camerasRepository.findById(id);
    return this.mapToCameraDto(refreshed ?? updated ?? existing, role);
  }

  private async syncUpdatedCamera(id: string, dto: UpdateCameraDto): Promise<void> {
    const hasFrigateSettingsPatch = [
      dto.detectWidth,
      dto.detectHeight,
      dto.fps,
      dto.detectionEnabled,
      dto.retentionDays,
      dto.minInitializedFrames,
      dto.maxDisappearedFrames,
      dto.personMinScore,
      dto.personThreshold,
      dto.personMinArea,
      dto.snapshotsEnabled,
      dto.snapshotBoundingBox,
      dto.recordingEnabled,
      dto.detectionRetentionDays,
    ].some((value) => value !== undefined);

    if (hasFrigateSettingsPatch) {
      const settings = await this.camerasRepository.saveFrigateConfiguration(id, {
        detect_width: dto.detectWidth,
        detect_height: dto.detectHeight,
        detect_fps: dto.fps,
        min_initialized_frames: dto.minInitializedFrames,
        max_disappeared_frames: dto.maxDisappearedFrames,
        person_min_score: dto.personMinScore,
        person_threshold: dto.personThreshold,
        person_min_area: dto.personMinArea,
        snapshots_enabled: dto.snapshotsEnabled,
        snapshot_bounding_box: dto.snapshotBoundingBox,
        recording_enabled: dto.recordingEnabled,
        detection_retention_days: dto.detectionRetentionDays ?? dto.retentionDays,
      });
      await this.frigateSyncService.syncCamera(id, settings.config_version).catch((error) => {
        this.logger.warn(`Đồng bộ Frigate sau khi lưu cấu hình camera ${id} thất bại:`, error);
      });
    } else if (dto.rtspUrl !== undefined) {
      const configVersion = await this.camerasRepository.bumpFrigateConfigVersion(id);
      await this.frigateSyncService.syncCamera(id, configVersion).catch((error) => {
        this.logger.warn(`Đồng bộ Frigate sau khi đổi RTSP camera ${id} thất bại:`, error);
      });
    }
  }

  async deleteCamera(id: string, role: UserRole): Promise<void> {
    this.assertAdmin(role);
    const existing = await this.camerasRepository.findById(id);
    if (!existing) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${id}` },
      });
    }

    await this.camerasRepository.delete(id);
    if (existing.source_type_val === 'RTSP') await this.cameraSourcesService.stopCameraSource(id);
    this.invalidateDebugCache(id);
    this.logger.log(`Đã xóa camera ${existing.slug} (${id})`);
  }

  async getCameraSource(cameraId: string, role: UserRole): Promise<CameraSourceDetail> {
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    let source = await this.camerasRepository.findSourceByCameraId(cameraId);
    if (!source) {
      source = await this.camerasRepository.upsertSource(cameraId, {
        source_type: 'RTSP',
        rtsp_url: camera.rtsp_url,
        status: camera.is_enabled ? 'STARTING' : 'STOPPED',
      });
    }

    return this.mapToSourceDetail(source, role);
  }

  async updateCameraSource(
    cameraId: string,
    dto: UpdateCameraSourceDto,
    role: UserRole,
  ): Promise<CameraSourceDetail> {
    this.assertAdmin(role);
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    const currentSource = await this.camerasRepository.findSourceByCameraId(cameraId);
    if (currentSource && this.isSameSourceConfiguration(currentSource, dto)) {
      this.logger.debug(`Camera source ${camera.slug} is unchanged; skipping Frigate restart`);
      return this.mapToSourceDetail(currentSource, role);
    }

    if (
      currentSource &&
      (currentSource.source_type !== dto.sourceType || dto.sourceType === 'RTSP')
    ) {
      await this.cameraSourcesService.stopCameraSource(cameraId);
      this.detectionTracker.clearCamera(camera.slug);
    }

    const updatedSource = await this.camerasRepository.upsertSource(cameraId, {
      source_type: dto.sourceType,
      rtsp_url: dto.rtspUrl,
      video_object_key: dto.videoObjectId,
      video_loop: dto.videoLoop,
      transport: dto.transport ?? 'TCP',
      webcam_device_label: dto.webcamDeviceLabel,
      status: 'NOT_CONFIGURED',
    });
    if (camera.is_enabled && updatedSource.source_type === 'RTSP') {
      await this.cameraSourcesService.startCameraSource(cameraId, camera.slug, 'RTSP', {
        rtspUrl: updatedSource.rtsp_url ?? camera.rtsp_url,
        transport: updatedSource.transport,
      });
    }
    await this.camerasRepository.bumpFrigateConfigVersion(cameraId);
    await this.frigateSyncService.syncCamera(cameraId).catch((error) => {
      this.logger.warn(
        `Đồng bộ Frigate sau khi cập nhật nguồn camera ${cameraId} thất bại:`,
        error,
      );
    });

    this.invalidateDebugCache(cameraId);
    this.logger.log(`Cập nhật nguồn phát cho camera ${camera.slug} sang ${dto.sourceType}`);
    return this.mapToSourceDetail(updatedSource, role);
  }

  private isSameSourceConfiguration(
    source: CameraSourceRecord,
    dto: UpdateCameraSourceDto,
  ): boolean {
    return (
      source.source_type === dto.sourceType &&
      (dto.rtspUrl === undefined || source.rtsp_url === dto.rtspUrl) &&
      (dto.videoObjectId === undefined || source.video_object_key === dto.videoObjectId) &&
      (dto.videoLoop === undefined || source.video_loop === dto.videoLoop) &&
      source.transport === (dto.transport ?? 'TCP') &&
      (dto.webcamDeviceLabel === undefined || source.webcam_device_label === dto.webcamDeviceLabel)
    );
  }

  async testRtspConnection(
    cameraId: string,
    dto: TestRtspSourceDto,
    role: UserRole,
  ): Promise<RtspConnectionTestResult> {
    this.assertAdmin(role);
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }
    return this.cameraSourcesService.testRtspConnection(dto.rtspUrl, dto.transport);
  }

  async createBrowserPublishSession(
    cameraId: string,
    role: UserRole,
  ): Promise<BrowserSessionResult> {
    this.assertAdmin(role);
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    if (!camera.is_enabled || camera.source_type_val !== 'BROWSER_WEBCAM') {
      throw new BadRequestException({
        error: {
          code: 'SOURCE_NOT_CONFIGURED',
          message: 'Hãy bật camera và chọn nguồn Webcam Trình duyệt trước khi truyền phát.',
        },
      });
    }

    await this.camerasRepository.upsertSource(cameraId, { status: 'STARTING' });
    if (camera.sync_status !== 'SYNCED' || camera.applied_version !== camera.config_version) {
      const result = await this.frigateSyncService.syncCamera(cameraId);
      if (!result.success) {
        throw new ServiceUnavailableException({
          error: {
            code: result.errorCode ?? 'FRIGATE_SYNC_FAILED',
            message:
              result.errorMessage ?? 'Không thể đồng bộ camera với Frigate. Vui lòng thử lại.',
          },
        });
      }
    }

    return this.cameraSourcesService.createBrowserSession(camera.slug, cameraId);
  }

  async revokeBrowserPublishSession(cameraId: string, role: UserRole): Promise<void> {
    this.assertAdmin(role);
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    this.cameraSourcesService.revokeBrowserSession(cameraId);
    await this.camerasRepository.upsertSource(cameraId, { status: 'OFFLINE' });
  }

  async getCameraRuntimeStatus(cameraId: string): Promise<CameraRuntimeStatusResponse> {
    const record = await this.camerasRepository.findById(cameraId);
    if (!record) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    const camera = await this.reconcileRuntimeStatus(record);
    const runtimeStatus = this.calculateRuntimeStatus(camera.is_enabled, camera.source_status);

    return {
      cameraId: camera.id,
      runtimeStatus,
      isPublishing: camera.is_enabled && runtimeStatus === 'ONLINE',
      frigateSyncStatus: this.calculateSyncStatus(camera.sync_status),
      lastCheckedAt: new Date().toISOString(),
      details: {
        sourceType: camera.source_type_val ?? 'RTSP',
        ...this.sourceError(
          camera.source_type_val,
          camera.source_error_code,
          camera.source_error_msg,
        ),
      },
    };
  }

  async uploadCameraVideo(
    cameraId: string,
    file: UploadedVideoFile,
    loop: boolean = true,
    role: UserRole = 'ADMIN',
  ): Promise<CameraSourceDetail> {
    this.assertAdmin(role);
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    this.validateVideoUpload(file);

    const ext = path.extname(file.originalname).toLowerCase();
    const fileUuid = `${randomUUID()}${ext}`;
    const storagePath = path.resolve(
      readNonEmptyConfigString(this.configService, 'CAMERA_VIDEO_STORAGE_PATH', './storage/videos'),
    );

    if (!fs.existsSync(storagePath)) {
      fs.mkdirSync(storagePath, { recursive: true });
    }

    const newPath = path.resolve(storagePath, fileUuid);
    await fs.promises.writeFile(newPath, file.buffer);

    let updated: CameraSourceRecord;
    try {
      updated = await this.camerasRepository.upsertSource(cameraId, {
        source_type: 'VIDEO_FILE',
        video_object_key: fileUuid,
        video_original_name: file.originalname,
        video_loop: loop,
        status: camera.is_enabled ? 'STARTING' : 'OFFLINE',
      });
      await this.camerasRepository.bumpFrigateConfigVersion(cameraId);
    } catch (error) {
      await fs.promises.unlink(newPath).catch(() => undefined);
      throw error;
    }

    if (camera.source_video_key) {
      const oldPath = path.resolve(storagePath, path.basename(camera.source_video_key));
      if (fs.existsSync(oldPath)) {
        await fs.promises.unlink(oldPath).catch(() => undefined);
      }
    }

    if (camera.is_enabled) {
      await this.cameraSourcesService.startCameraSource(cameraId, camera.slug, 'VIDEO_FILE', {
        videoKey: fileUuid,
        loop,
      });
      await this.frigateSyncService.syncCamera(cameraId).catch((error) => {
        this.logger.warn(
          `Đồng bộ Frigate sau khi tải video cho camera ${cameraId} thất bại:`,
          error,
        );
      });
    }

    const refreshed = await this.camerasRepository.findSourceByCameraId(cameraId);
    return this.mapToSourceDetail(refreshed ?? updated, role);
  }

  private validateVideoUpload(file?: UploadedVideoFile): void {
    if (!file || !file.buffer) {
      throw new BadRequestException({
        error: { code: 'VIDEO_NOT_FOUND', message: 'Vui lòng chọn file video nguồn phát.' },
      });
    }

    if (file.size <= 0 || file.buffer.length === 0) {
      throw new BadRequestException({
        error: { code: 'VIDEO_EMPTY', message: 'File video nguồn phát đang rỗng (0 byte).' },
      });
    }

    const maxBytes = readPositiveConfigNumber(
      this.configService,
      'CAMERA_VIDEO_MAX_BYTES',
      524288000,
    );
    if (file.size > maxBytes) {
      throw new BadRequestException({
        error: {
          code: 'VIDEO_TOO_LARGE',
          message: `Dung lượng video vượt quá giới hạn (${Math.round(maxBytes / (1024 * 1024))}MB)`,
        },
      });
    }

    const ext = path.extname(file.originalname).toLowerCase();
    if (!['.mp4', '.mkv'].includes(ext)) {
      throw new BadRequestException({
        error: {
          code: 'VIDEO_INVALID_FORMAT',
          message: 'Định dạng video không được hỗ trợ. Chỉ chấp nhận MP4 hoặc MKV',
        },
      });
    }
  }

  async deleteCameraVideo(cameraId: string, role: UserRole): Promise<void> {
    this.assertAdmin(role);
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    await this.cameraSourcesService.stopCameraSource(cameraId);

    if (camera.source_video_key) {
      const storagePath = path.resolve(
        readNonEmptyConfigString(
          this.configService,
          'CAMERA_VIDEO_STORAGE_PATH',
          './storage/videos',
        ),
      );
      const targetPath = path.resolve(storagePath, path.basename(camera.source_video_key));
      if (fs.existsSync(targetPath)) {
        try {
          fs.unlinkSync(targetPath);
        } catch {
          /* ignore */
        }
      }
    }

    await this.camerasRepository.upsertSource(cameraId, {
      video_object_key: null,
      video_original_name: null,
      status: 'NOT_CONFIGURED',
    });
    await this.camerasRepository.bumpFrigateConfigVersion(cameraId);
    await this.frigateSyncService.syncCamera(cameraId).catch((error) => {
      this.logger.warn(`Đồng bộ Frigate sau khi xóa video camera ${cameraId} thất bại:`, error);
    });
  }

  async startCameraSource(cameraId: string, role: UserRole): Promise<CameraSourceDetail> {
    this.assertAdmin(role);
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    const source = await this.camerasRepository.findSourceByCameraId(cameraId);
    if (!source) {
      throw new NotFoundException({
        error: {
          code: 'CAMERA_SOURCE_NOT_FOUND',
          message: 'Chưa cấu hình nguồn phát cho camera này',
        },
      });
    }

    if (source.source_type === 'VIDEO_FILE' && !source.video_object_key) {
      throw new BadRequestException({
        error: { code: 'SOURCE_NOT_CONFIGURED', message: 'Chưa tải lên file video nguồn phát' },
      });
    }

    if (source.source_type === 'RTSP' && !source.rtsp_url) {
      throw new BadRequestException({
        error: { code: 'SOURCE_NOT_CONFIGURED', message: 'Chưa cấu hình URL RTSP' },
      });
    }

    await this.cameraSourcesService.startCameraSource(cameraId, camera.slug, source.source_type, {
      videoKey: source.video_object_key,
      loop: source.video_loop,
      rtspUrl: source.rtsp_url,
      transport: source.transport,
    });
    await this.frigateSyncService.syncCamera(cameraId).catch((error) => {
      this.logger.warn(`Đồng bộ Frigate khi khởi động nguồn camera ${cameraId} thất bại:`, error);
    });
    this.invalidateDebugCache(cameraId);

    const refreshed = await this.camerasRepository.findSourceByCameraId(cameraId);
    return this.mapToSourceDetail(refreshed ?? source, role);
  }

  async stopCameraSource(cameraId: string, role: UserRole): Promise<CameraSourceDetail> {
    this.assertAdmin(role);
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    await this.cameraSourcesService.stopCameraSource(cameraId);
    this.invalidateDebugCache(cameraId);

    const refreshed = await this.camerasRepository.findSourceByCameraId(cameraId);
    if (!refreshed) {
      throw new NotFoundException({
        error: { code: 'CAMERA_SOURCE_NOT_FOUND', message: 'Không tìm thấy nguồn phát' },
      });
    }

    return this.mapToSourceDetail(refreshed, role);
  }

  private getDebugCacheGeneration(cameraId: string): number {
    return this.debugCacheGeneration.get(cameraId) ?? 0;
  }

  private invalidateDebugCache(cameraId: string): void {
    this.debugCacheGeneration.set(cameraId, this.getDebugCacheGeneration(cameraId) + 1);
    this.debugCameraCache.delete(cameraId);
    this.debugSnapshotCache.delete(cameraId);
    this.staleOnlineSince.delete(cameraId);
  }

  private async refreshDebugCamera(cameraId: string): Promise<CameraAggregateRecord | null> {
    const generation = this.getDebugCacheGeneration(cameraId);
    const rawRecord = await this.camerasRepository.findById(cameraId);
    if (!rawRecord) {
      if (this.getDebugCacheGeneration(cameraId) === generation) {
        this.invalidateDebugCache(cameraId);
      }
      return null;
    }
    const reconciled = await this.reconcileRuntimeStatus(rawRecord);
    if (this.getDebugCacheGeneration(cameraId) === generation) {
      this.debugCameraCache.set(cameraId, { camera: reconciled, expiresAt: Date.now() + 15_000 });
    }
    return reconciled;
  }

  private async refreshDebugSnapshot(cameraId: string): Promise<string | null> {
    const generation = this.getDebugCacheGeneration(cameraId);
    const cachedSnapshot = this.debugSnapshotCache.get(cameraId);
    const latestSnapshotKey = await this.camerasRepository.findLatestSnapshotKey(cameraId);
    if (!latestSnapshotKey) {
      if (this.getDebugCacheGeneration(cameraId) === generation) {
        this.debugSnapshotCache.set(cameraId, {
          url: null,
          key: null,
          expiresAt: Date.now() + 15_000,
        });
      }
      return null;
    }
    if (cachedSnapshot?.key === latestSnapshotKey && cachedSnapshot.url) {
      if (this.getDebugCacheGeneration(cameraId) === generation) {
        this.debugSnapshotCache.set(cameraId, {
          url: cachedSnapshot.url,
          key: latestSnapshotKey,
          expiresAt: Date.now() + 15_000,
        });
      }
      return cachedSnapshot.url;
    }
    const snapshotResult = await this.storageService
      .getPresignedUrl(latestSnapshotKey)
      .catch(() => null);
    const url = snapshotResult?.url ?? null;
    if (this.getDebugCacheGeneration(cameraId) === generation) {
      this.debugSnapshotCache.set(cameraId, {
        url,
        key: latestSnapshotKey,
        expiresAt: Date.now() + 15_000,
      });
    }
    return url;
  }

  private scheduleDebugRefresh(cameraId: string, kind: 'camera' | 'snapshot'): void {
    const key = `${kind}:${cameraId}`;
    const generation = this.getDebugCacheGeneration(cameraId);
    if (this.debugRefreshInFlight.get(key) === generation) return;
    this.debugRefreshInFlight.set(key, generation);
    const refresh =
      kind === 'camera' ? this.refreshDebugCamera(cameraId) : this.refreshDebugSnapshot(cameraId);
    void refresh
      .catch(() => undefined)
      .finally(() => {
        if (this.debugRefreshInFlight.get(key) === generation) {
          this.debugRefreshInFlight.delete(key);
        }
      });
  }

  async getCameraDebugStream(cameraId: string, actorId?: string): Promise<CameraDebugStream> {
    const now = Date.now();
    const cachedCamera = this.debugCameraCache.get(cameraId);
    let camera: CameraAggregateRecord;

    if (cachedCamera) {
      camera = cachedCamera.camera;
      if (cachedCamera.expiresAt <= now) this.scheduleDebugRefresh(cameraId, 'camera');
    } else {
      const loaded = await this.refreshDebugCamera(cameraId);
      if (!loaded) {
        throw new NotFoundException({
          error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
        });
      }
      camera = loaded;
    }

    const cachedSnapshot = this.debugSnapshotCache.get(cameraId);
    if (!cachedSnapshot || cachedSnapshot.expiresAt <= now) {
      this.scheduleDebugRefresh(cameraId, 'snapshot');
    }

    const readSession = this.cameraSourcesService.createBrowserReadSession(
      camera.slug,
      camera.id,
      actorId,
    );

    const isCameraActive = camera.is_enabled;

    const serverTime = Date.now();
    return {
      cameraId: camera.id,
      streamUrl: readSession.streamUrl,
      snapshotUrl: cachedSnapshot?.url ?? null,
      serverTime,
      detectionFrames: isCameraActive
        ? this.detectionTracker.frames
            .get(camera.slug)
            .slice(-4)
            .map((frame) => ({
              frameTime: frame.frameTime,
              detections: frame.objects.map((object) => ({
                ...this.mapDebugDetection(
                  { ...object, confidence: object.score },
                  camera.detect_width,
                  camera.detect_height,
                  1,
                ),
                id: object.id,
                observedAt: object.observedAt,
              })),
            }))
        : [],
      detections: isCameraActive
        ? this.detectionTracker
            .getActiveDetections(camera.slug)
            .map((detection) =>
              this.mapDebugDetection(detection, camera.detect_width, camera.detect_height),
            )
        : [],
      activeZones: isCameraActive ? this.detectionTracker.getActiveZones(camera.slug) : [],
    };
  }

  async streamCameraDebug(
    cameraId: string,
    token?: string,
    intervalMs?: number,
  ): Promise<Observable<MessageEvent>> {
    const actor = await this.verifyDebugStreamActor(token);
    await this.assertCameraStreamAccess(actor, cameraId);

    const tickMs =
      typeof intervalMs === 'number' && Number.isFinite(intervalMs)
        ? Math.min(
            DEBUG_SSE_MAX_INTERVAL_MS,
            Math.max(DEBUG_SSE_MIN_INTERVAL_MS, Math.round(intervalMs)),
          )
        : DEBUG_SSE_DEFAULT_INTERVAL_MS;

    const initialSnapshot = await this.getCameraDebugStream(cameraId, actor.sub);

    return new Observable<MessageEvent>((subscriber) => {
      let closed = false;
      let inFlight = false;
      let lastSignature = this.debugFrameSignature(initialSnapshot);
      let lastEmitAt = Date.now();

      subscriber.next({ type: 'debug.frame', data: JSON.stringify(initialSnapshot) });

      const timer = setInterval(() => {
        if (closed || inFlight) return;
        inFlight = true;
        void this.getCameraDebugStream(cameraId, actor.sub)
          .then((snapshot) => {
            if (closed) return;
            const signature = this.debugFrameSignature(snapshot);
            const now = Date.now();
            if (signature !== lastSignature || now - lastEmitAt >= DEBUG_SSE_HEARTBEAT_MS) {
              lastSignature = signature;
              lastEmitAt = now;
              subscriber.next({ type: 'debug.frame', data: JSON.stringify(snapshot) });
            }
          })
          .catch((error: unknown) => {
            if (closed) return;
            if (
              error instanceof NotFoundException ||
              error instanceof ForbiddenException ||
              error instanceof UnauthorizedException
            ) {
              closed = true;
              clearInterval(timer);
              subscriber.complete();
            }
          })
          .finally(() => {
            inFlight = false;
          });
      }, tickMs);

      return () => {
        closed = true;
        clearInterval(timer);
      };
    });
  }

  private async verifyDebugStreamActor(token?: string): Promise<TokenClaims> {
    if (!token || !this.tokenService) {
      throw new UnauthorizedException({
        error: { code: 'UNAUTHORIZED', message: 'Thiếu token xác thực cho SSE debug-stream.' },
      });
    }
    try {
      return await this.tokenService.verifyAccessToken(token);
    } catch (error: unknown) {
      if (error instanceof ForbiddenException) throw error;
      throw new UnauthorizedException({
        error: {
          code: 'INVALID_TOKEN',
          message: 'Token cho SSE debug-stream không hợp lệ hoặc đã hết hạn.',
        },
      });
    }
  }

  private async assertCameraStreamAccess(actor: TokenClaims, cameraId: string): Promise<void> {
    if (isSystemAdmin(actor)) return;
    const access = await this.camerasRepository.checkCameraAccess(actor.sub, cameraId);
    if (access === 'NOT_FOUND') {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }
    if (access === 'FORBIDDEN') {
      throw new ForbiddenException('Bạn không có quyền truy cập dữ liệu này.');
    }
  }

  private debugFrameSignature(snapshot: CameraDebugStream): string {
    return JSON.stringify({
      streamUrl: snapshot.streamUrl,
      snapshotUrl: snapshot.snapshotUrl,
      detectionFrames: snapshot.detectionFrames,
      detections: snapshot.detections,
      activeZones: snapshot.activeZones,
    });
  }

  async retryFrigateSync(
    cameraId: string,
    role: UserRole,
  ): Promise<{
    cameraId: string;
    configVersion: number;
    syncStatus: 'PENDING' | 'SYNCED' | 'FAILED';
  }> {
    this.assertAdmin(role);
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    const targetVersion = camera.config_version ?? 1;
    if (typeof this.camerasRepository.reopenFrigateSyncJob === 'function') {
      await this.camerasRepository.reopenFrigateSyncJob(cameraId, targetVersion);
    }
    const syncResult = await this.frigateSyncService.syncCamera(cameraId);
    if (syncResult.success && typeof this.camerasRepository.completeFrigateSyncJob === 'function') {
      await this.camerasRepository.completeFrigateSyncJob(cameraId, targetVersion);
    }

    return {
      cameraId,
      configVersion: syncResult.configVersion,
      syncStatus: syncResult.syncStatus,
    };
  }

  async getCameraZones(cameraId: string): Promise<
    Array<{
      id: string;
      cameraId: string;
      name: string;
      slug: string;
      zoneType: string;
      polygon: number[][];
      isEnabled: boolean;
    }>
  > {
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      throw new NotFoundException({
        error: { code: 'CAMERA_NOT_FOUND', message: `Không tìm thấy camera với ID: ${cameraId}` },
      });
    }

    return await this.camerasRepository.findZonesByCameraId(cameraId);
  }

  // -------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------

  private assertAdmin(role: UserRole): void {
    if (!['ADMIN', 'CAREGIVER'].includes(role)) {
      throw new ForbiddenException({
        error: {
          code: 'FORBIDDEN',
          message: 'Chỉ chủ hộ hoặc quản trị viên được thực hiện thao tác này.',
        },
      });
    }
  }

  private calculateRuntimeStatus(
    isEnabled: boolean,
    sourceStatus: string | null,
  ): CameraRuntimeStatus {
    if (!isEnabled) return 'DISABLED';
    if (sourceStatus === 'ONLINE') return 'ONLINE';
    if (sourceStatus === 'STARTING') return 'STARTING';
    if (sourceStatus === 'FAILED') return 'FAILED';
    return 'OFFLINE';
  }

  private async reconcileRuntimeStatus(
    camera: CameraAggregateRecord,
  ): Promise<CameraAggregateRecord> {
    if (!camera.is_enabled) {
      this.staleOnlineSince.delete(camera.id);
      return camera;
    }

    if (camera.source_status === 'ONLINE') {
      return await this.reconcileOnlineCamera(camera);
    }

    try {
      if (!(await this.frigateSyncService.isCameraReceivingFrames(camera.slug))) return camera;
      this.staleOnlineSince.delete(camera.id);
      await this.cameraSourcesService.markCameraOnline(camera.id);
      return { ...camera, source_status: 'ONLINE' };
    } catch (error) {
      this.logger.warn(
        `Khong the doi soat frame Frigate cho camera ${camera.slug}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return camera;
    }
  }

  private async reconcileOnlineCamera(
    camera: CameraAggregateRecord,
  ): Promise<CameraAggregateRecord> {
    if (
      typeof this.frigateSyncService.probeCameraReceivingFrames !== 'function' ||
      typeof this.cameraSourcesService.markCameraOffline !== 'function'
    ) {
      return camera;
    }

    try {
      const receiving = await this.frigateSyncService.probeCameraReceivingFrames(camera.slug);
      if (receiving === true || receiving === null) {
        this.staleOnlineSince.delete(camera.id);
        return camera;
      }

      const offlineGraceMs = readPositiveConfigNumber(
        this.configService,
        'CAMERA_OFFLINE_GRACE_MS',
        DEFAULT_CAMERA_OFFLINE_GRACE_MS,
      );
      const now = Date.now();
      const startedAtMs = this.parseTimestampMs(camera.source_started_at);
      if (startedAtMs !== null && now - startedAtMs < offlineGraceMs) {
        return camera;
      }

      const sourceStoppedLocally = this.isLocalSourceInactive(camera);
      if (!sourceStoppedLocally) {
        const firstZeroAt = this.staleOnlineSince.get(camera.id);
        if (firstZeroAt === undefined) {
          this.staleOnlineSince.set(camera.id, now);
          return camera;
        }
        if (now - firstZeroAt < offlineGraceMs) {
          return camera;
        }
      }

      this.staleOnlineSince.delete(camera.id);
      await this.cameraSourcesService.markCameraOffline(camera.id);
      return { ...camera, source_status: 'OFFLINE' };
    } catch (error) {
      this.logger.warn(
        `Khong the doi soat trang thai offline Frigate cho camera ${camera.slug}: ${error instanceof Error ? error.message : String(error)}`,
      );
      return camera;
    }
  }

  private isLocalSourceInactive(camera: CameraAggregateRecord): boolean {
    if (
      camera.source_type_val === 'VIDEO_FILE' &&
      typeof this.cameraSourcesService.isSourceRunning === 'function'
    ) {
      return !this.cameraSourcesService.isSourceRunning(camera.id);
    }
    if (
      camera.source_type_val === 'BROWSER_WEBCAM' &&
      typeof this.cameraSourcesService.hasActiveBrowserSession === 'function'
    ) {
      return !this.cameraSourcesService.hasActiveBrowserSession(camera.id);
    }
    return false;
  }

  private parseTimestampMs(value?: Date | string | null): number | null {
    if (!value) return null;
    const ms = value instanceof Date ? value.getTime() : Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }

  private mapDebugDetection(
    detection: { label: string; confidence: number; box: number[] },
    frameWidth: number,
    frameHeight: number,
    boxFit?: number,
  ): CameraDebugStream['detections'][number] {
    const [rawXmin, rawYmin, rawXmax, rawYmax] = detection.box;
    const coordinatesAreNormalized = detection.box.every((value) => value >= 0 && value <= 1);
    const normalize = (value: number): number => Number(Math.min(1, Math.max(0, value)).toFixed(6));

    const x1 = coordinatesAreNormalized ? rawXmin : rawXmin / frameWidth;
    const y1 = coordinatesAreNormalized ? rawYmin : rawYmin / frameHeight;
    const x2 = coordinatesAreNormalized ? rawXmax : rawXmax / frameWidth;
    const y2 = coordinatesAreNormalized ? rawYmax : rawYmax / frameHeight;

    const rawMinX = Math.min(x1, x2);
    const rawMaxX = Math.max(x1, x2);
    const rawMinY = Math.min(y1, y2);
    const rawMaxY = Math.max(y1, y2);

    const rawW = rawMaxX - rawMinX;
    const centerX = (rawMinX + rawMaxX) / 2;

    // Tinh chỉnh bề ngang (fit horizontal width) để ôm sát thân người:
    // Model detector (MobileNet-SSD) thường quét rộng sang hai bên do bao gồm cả
    // tay vịn ghế, khoảng không dưới nách/cùi chỏ hoặc vật thể nền xung quanh.
    // Thu hẹp bề ngang quanh tâm người (fitFactor 0.75) để viền ôm sát cơ thể.
    const fitFactor =
      boxFit ?? Number(this.configService.get('CAMERA_PERSON_BOX_FIT_FACTOR', 0.75));
    const effectiveFit =
      Number.isFinite(fitFactor) && fitFactor > 0 && fitFactor <= 1 ? fitFactor : 0.75;
    const fittedHalfW = (rawW * effectiveFit) / 2;

    const xMin = normalize(Math.max(0, centerX - fittedHalfW));
    const xMax = normalize(Math.min(1, centerX + fittedHalfW));
    const yMin = normalize(rawMinY);
    const yMax = normalize(rawMaxY);

    return {
      label: detection.label,
      confidence: detection.confidence,
      box: [yMin, xMin, yMax, xMax],
      footPoint: [normalize((xMin + xMax) / 2), yMax],
    };
  }

  private calculateSyncStatus(status: string | null): 'PENDING' | 'SYNCED' | 'FAILED' {
    if (status === 'SYNCED' || status === 'FAILED') return status;
    return 'PENDING';
  }

  private buildSourceInfo(r: CameraAggregateRecord): CameraSourceInfo {
    const isPublishing = r.is_enabled && r.source_status === 'ONLINE';
    // A source URL can contain credentials. Keep it out of display metadata for every role.
    const isVideo = r.source_type_val === 'VIDEO_FILE';
    const displayName =
      (isVideo ? r.source_video_name : null) ?? (r.source_type_val ? r.name : null);
    return {
      type: r.source_type_val ?? 'RTSP',
      displayName,
      isPublishing,
      lastError: this.sourceError(r.source_type_val, r.source_error_code, r.source_error_msg)
        .errorMessage,
      requiresBrowserPublisher: r.source_type_val === 'BROWSER_WEBCAM',
    };
  }

  private buildFrigateSettings(r: CameraAggregateRecord): CameraDto['frigateSettings'] {
    return {
      detectWidth: valueOr(r.frigate_detect_width, valueOr(r.detect_width, DEFAULT_PREVIEW_WIDTH)),
      detectHeight: valueOr(
        r.frigate_detect_height,
        valueOr(r.detect_height, DEFAULT_PREVIEW_HEIGHT),
      ),
      detectFps: valueOr(r.frigate_detect_fps, valueOr(r.fps, 5)),
      minInitializedFrames: valueOr(r.min_initialized_frames, 5),
      maxDisappearedFrames: valueOr(r.max_disappeared_frames, 25),
      personMinScore: Number(valueOr(r.person_min_score, 0.5)),
      personThreshold: Number(valueOr(r.person_threshold, 0.7)),
      personMinArea: valueOr(r.person_min_area, 1500),
      snapshotsEnabled: valueOr(r.snapshots_enabled, true),
      snapshotBoundingBox: valueOr(r.snapshot_bounding_box, true),
      recordingEnabled: valueOr(r.recording_enabled, true),
      detectionRetentionDays: valueOr(r.detection_retention_days, valueOr(r.retention_days, 7)),
    };
  }

  private redactCredentials(value: string | null): string | null {
    if (!value) return null;
    return value.replace(/(rtsps?:\/\/)[^:/@\s]+:[^@/\s]+@/gi, '$1***:***@');
  }

  private buildFrigateSyncInfo(
    r: CameraAggregateRecord,
    syncStatus: 'PENDING' | 'SYNCED' | 'FAILED',
  ): CameraFrigateSyncInfo {
    const configVer = r.config_version ?? 1;
    return {
      status: syncStatus,
      configVersion: configVer,
      appliedVersion: r.applied_version ?? null,
      errorCode: r.sync_error_code ?? null,
      errorMessage: r.sync_error_message ?? null,
    };
  }

  private mapToCameraDto(r: CameraAggregateRecord, role: UserRole): CameraDto {
    const isMasked = !['ADMIN', 'CAREGIVER'].includes(role);
    const maskedRtsp = isMasked
      ? null
      : r.rtsp_url
        ? r.rtsp_url.replace(/(rtsp:\/\/[^:]+:)[^@]+(@.*)/, '$1***$2')
        : null;

    const runtimeStatus = this.calculateRuntimeStatus(r.is_enabled, r.source_status);
    const syncStatus = this.calculateSyncStatus(r.sync_status);

    return {
      id: r.id,
      deviceId: r.device_id,
      name: r.name,
      slug: r.slug,
      rtspUrl: maskedRtsp,
      detectWidth: r.detect_width,
      detectHeight: r.detect_height,
      fps: r.fps,
      timezone: r.timezone,
      isEnabled: r.is_enabled,
      detectionEnabled: r.detection_enabled,
      retentionDays: r.retention_days,
      sourceType: r.source_type_val ?? 'RTSP',
      runtimeStatus,
      source: this.buildSourceInfo(r),
      frigateSync: this.buildFrigateSyncInfo(r, syncStatus),
      frigateSettings: this.buildFrigateSettings(r),
      debugCapabilities: {
        personBoundary: true,
        zoneBoundary: true,
      },
      configVersion: r.config_version ?? 1,
      syncStatus,
      zoneCount: Number(r.zone_count ?? 0),
      createdAt: r.created_at ? r.created_at.toISOString() : new Date().toISOString(),
    };
  }

  private sourceError(
    sourceType: CameraSourceRecord['source_type'] | null,
    code: string | null,
    message: string | null,
  ): { errorCode: string | null; errorMessage: string | null } {
    if (sourceType !== 'VIDEO_FILE' && code === 'VIDEO_NOT_FOUND') {
      return { errorCode: null, errorMessage: null };
    }
    return { errorCode: code, errorMessage: this.redactCredentials(message) };
  }

  private mapToSourceDetail(s: CameraSourceRecord, role: UserRole): CameraSourceDetail {
    const isMasked = !['ADMIN', 'CAREGIVER'].includes(role);
    const maskedRtsp = isMasked
      ? null
      : s.rtsp_url
        ? s.rtsp_url.replace(/(rtsp:\/\/[^:]+:)[^@]+(@.*)/, '$1***$2')
        : null;

    const { errorCode, errorMessage } = this.sourceError(
      s.source_type,
      s.last_error_code,
      s.last_error_message,
    );
    return {
      id: s.id,
      cameraId: s.camera_id,
      sourceType: s.source_type,
      rtspUrl: maskedRtsp,
      videoOriginalName: s.source_type === 'VIDEO_FILE' ? s.video_original_name : null,
      videoLoop: s.video_loop,
      transport: s.transport,
      inputFormat: s.input_format,
      webcamDeviceLabel: s.webcam_device_label,
      status: s.status,
      lastErrorCode: errorCode,
      lastErrorMessage: errorMessage,
      startedAt: s.started_at ? s.started_at.toISOString() : null,
      stoppedAt: s.stopped_at ? s.stopped_at.toISOString() : null,
      updatedAt: s.updated_at ? s.updated_at.toISOString() : new Date().toISOString(),
    };
  }
}
