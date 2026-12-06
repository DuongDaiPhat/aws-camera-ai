import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CamerasRepository } from '../cameras/cameras.repository';
import { readNonEmptyConfigString, readPositiveConfigNumber } from '../config/env-config';
import { FrigateClientService, type FrigateRuntimeState } from './frigate-client.service';
import { FrigateConfigService } from './frigate-config.service';

export interface FrigateSyncResult {
  success: boolean;
  cameraId: string;
  configVersion: number;
  syncStatus: 'SYNCED' | 'FAILED';
  errorCode?: string | null;
  errorMessage?: string | null;
}

@Injectable()
export class FrigateSyncService {
  private readonly logger = new Logger(FrigateSyncService.name);
  private readonly syncLocks = new Set<string>();
  private readonly mediamtxRtspBaseUrl: string;
  private readonly frigateInstanceKey: string;
  private readonly mediaMtxPublishUsername: string;
  private readonly mediaMtxPublishPassword: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly camerasRepository: CamerasRepository,
    private readonly frigateClient: FrigateClientService,
    private readonly frigateConfig: FrigateConfigService,
  ) {
    this.mediamtxRtspBaseUrl = readNonEmptyConfigString(
      this.configService,
      'MEDIAMTX_RTSP_URL',
      'rtsp://localhost:8554',
    );
    this.frigateInstanceKey = readNonEmptyConfigString(
      this.configService,
      'FRIGATE_URL',
      'http://localhost:5000',
    );
    this.mediaMtxPublishUsername = readNonEmptyConfigString(
      this.configService,
      'MEDIAMTX_PUBLISH_USERNAME',
      'cam-internal',
    );
    this.mediaMtxPublishPassword = readNonEmptyConfigString(
      this.configService,
      'MEDIAMTX_PUBLISH_PASSWORD',
      'local-dev-password',
    );
  }

  async syncCamera(cameraId: string, expectedVersion?: number): Promise<FrigateSyncResult> {
    if (this.syncLocks.has(this.frigateInstanceKey)) {
      return {
        success: false,
        cameraId,
        configVersion: expectedVersion ?? 1,
        syncStatus: 'FAILED',
        errorCode: 'CAMERA_ALREADY_TRANSITIONING',
        errorMessage: 'Camera đang trong quá trình đồng bộ, vui lòng thử lại sau',
      };
    }

    this.syncLocks.add(this.frigateInstanceKey);
    try {
      return await this.executeSync(cameraId, expectedVersion);
    } finally {
      this.syncLocks.delete(this.frigateInstanceKey);
    }
  }

  async waitForCameraFrames(slug: string): Promise<boolean> {
    const timeoutMs = readPositiveConfigNumber(
      this.configService,
      'CAMERA_SOURCE_START_TIMEOUT_MS',
      10000,
    );
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        if (await this.frigateClient.isCameraReceivingFrames(slug)) return true;
      } catch {
        // Frigate may need a few seconds to apply the camera configuration.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return false;
  }

  async isCameraReceivingFrames(slug: string): Promise<boolean> {
    try {
      return await this.frigateClient.isCameraReceivingFrames(slug);
    } catch {
      return false;
    }
  }

  async probeCameraReceivingFrames(slug: string): Promise<boolean | null> {
    try {
      return await this.frigateClient.probeCameraReceivingFrames(slug);
    } catch {
      return null;
    }
  }

  private async executeSync(
    cameraId: string,
    expectedVersion?: number,
  ): Promise<FrigateSyncResult> {
    const camera = await this.camerasRepository.findById(cameraId);
    if (!camera) {
      return {
        success: false,
        cameraId,
        configVersion: expectedVersion ?? 1,
        syncStatus: 'FAILED',
        errorCode: 'CAMERA_NOT_FOUND',
        errorMessage: `Không tìm thấy camera với ID: ${cameraId}`,
      };
    }

    const currentSettings = await this.camerasRepository.findFrigateSettingsByCameraId(cameraId);
    const targetVersion = expectedVersion ?? currentSettings?.config_version ?? 1;

    if (
      expectedVersion !== undefined &&
      expectedVersion !== (currentSettings?.config_version ?? 1)
    ) {
      return {
        success: false,
        cameraId,
        configVersion: currentSettings?.config_version ?? 1,
        syncStatus: 'FAILED',
        errorCode: 'CONFIG_VERSION_CONFLICT',
        errorMessage: 'Camera config version has changed; reload before retrying sync.',
      };
    }

    try {
      // A previous save may still be restarting the shared Frigate instance.
      const beforeRestart = await this.waitForRuntime();
      // 1. Lấy cấu hình thô hiện tại từ Frigate
      const rawConfig = await this.frigateClient.getRawConfig();

      const latestSettings = await this.camerasRepository.findFrigateSettingsByCameraId(cameraId);
      if ((latestSettings?.config_version ?? 1) !== targetVersion) {
        return {
          success: false,
          cameraId,
          configVersion: latestSettings?.config_version ?? 1,
          syncStatus: 'FAILED',
          errorCode: 'CONFIG_VERSION_CONFLICT',
          errorMessage: 'Camera config changed while Frigate config was being prepared.',
        };
      }

      const zones =
        typeof this.camerasRepository.findZonesByCameraId === 'function'
          ? await this.camerasRepository.findZonesByCameraId(cameraId)
          : [];

      // 2. Sinh cấu hình mới bảo toàn toàn bộ polygon zones của Thành viên C
      const updatedConfig = this.frigateConfig.generateUpdatedConfig(rawConfig, {
        camera,
        settings: currentSettings,
        zones,
        mediamtxRtspBaseUrl: this.getMediaMtxRtspBaseUrl(),
      });

      const enabledSlugs = zones.filter((zone) => zone.isEnabled).map((zone) => zone.slug);
      const removedSlugs = (currentSettings?.managed_zone_slugs ?? []).filter(
        (slug) => !enabledSlugs.includes(slug),
      );
      await this.applyConfig(
        rawConfig,
        updatedConfig,
        beforeRestart,
        camera.slug,
        enabledSlugs,
        removedSlugs,
      );

      const settingsAfterApply =
        await this.camerasRepository.findFrigateSettingsByCameraId(cameraId);
      if ((settingsAfterApply?.config_version ?? 1) !== targetVersion) {
        throw new Error('CONFIG_VERSION_CONFLICT');
      }

      // 4. Cập nhật trạng thái thành công trong Database
      const updatedSettings = await this.camerasRepository.updateFrigateSettings(cameraId, {
        sync_status: 'SYNCED',
        applied_version: targetVersion,
        sync_error_code: null,
        sync_error_message: null,
        ...(zones.length > 0 || (currentSettings?.managed_zone_slugs?.length ?? 0) > 0
          ? { managed_zone_slugs: zones.map((zone) => zone.slug) }
          : {}),
      });

      this.logger.log(
        `Đồng bộ cấu hình Frigate thành công cho camera ${camera.slug} (Version ${updatedSettings.config_version})`,
      );

      return {
        success: true,
        cameraId,
        configVersion: updatedSettings.config_version,
        syncStatus: 'SYNCED',
      };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : 'Lỗi đồng bộ cấu hình Frigate';
      const msg = this.sanitizeError(rawMessage);
      this.logger.error(`Đồng bộ Frigate thất bại cho camera ${camera.slug}:`, msg);

      // Đánh dấu FAILED và lưu mã lỗi để người dùng có thể bấm Thử lại
      await this.camerasRepository.updateFrigateSettings(cameraId, {
        sync_status: 'FAILED',
        sync_error_code: 'FRIGATE_SYNC_FAILED',
        sync_error_message: msg,
      });

      return {
        success: false,
        cameraId,
        configVersion: targetVersion,
        syncStatus: 'FAILED',
        errorCode: 'FRIGATE_SYNC_FAILED',
        errorMessage: msg,
      };
    }
  }

  private async applyConfig(
    rawConfig: string,
    expectedConfig: string,
    running: FrigateRuntimeState,
    cameraSlug: string,
    expectedSlugs: string[],
    removedSlugs: string[],
  ): Promise<void> {
    const isApplied = (state: FrigateRuntimeState): boolean =>
      this.frigateConfig.hasAppliedSettings(state.rawConfig, expectedConfig, cameraSlug) &&
      (typeof this.frigateConfig.hasAppliedZones !== 'function' ||
        this.frigateConfig.hasAppliedZones(
          state.rawConfig,
          cameraSlug,
          expectedSlugs,
          removedSlugs,
        ));

    if (this.frigateConfig.hasSameConfig(rawConfig, expectedConfig) && isApplied(running)) return;

    await this.frigateClient.saveConfig(expectedConfig);
    await this.waitForRuntime(
      (state) => state.startedAt > running.startedAt + 2 && isApplied(state),
    );
  }

  private async waitForRuntime(
    matches: (state: FrigateRuntimeState) => boolean = () => true,
  ): Promise<FrigateRuntimeState> {
    const timeoutMs = Number(this.configService.get('FRIGATE_SYNC_TIMEOUT_MS', 45000));
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const state = await this.frigateClient.getRuntimeState();
        if (matches(state)) return state;
      } catch {
        // Connection failures and HTTP 500/502 are expected during restart.
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error('Frigate chưa sẵn sàng hoặc chưa áp dụng cấu hình trong thời gian chờ.');
  }

  private sanitizeError(message: string): string {
    return message.replace(/(rtsps?:\/\/)[^:/@\s]+:[^@/\s]+@/gi, '$1***:***@').slice(0, 500);
  }

  private getMediaMtxRtspBaseUrl(): string {
    const url = new URL(this.mediamtxRtspBaseUrl);
    url.username = this.mediaMtxPublishUsername;
    url.password = this.mediaMtxPublishPassword;
    return url.toString().replace(/\/$/, '');
  }
}
