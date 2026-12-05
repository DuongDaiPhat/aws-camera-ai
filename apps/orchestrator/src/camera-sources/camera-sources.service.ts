import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { SOURCE_RUNNER, type ISourceRunner } from './source-runner.interface';
import {
  MediaMtxService,
  type BrowserReadSessionResult,
  type BrowserSessionResult,
} from './media-mtx.service';
import { CameraSourcesRepository } from './camera-sources.repository';
import type { CameraSourceType } from '../cameras/cameras.types';
import {
  RtspSourceTesterService,
  type RtspConnectionTestResult,
} from './rtsp-source-tester.service';

@Injectable()
export class CameraSourcesService implements OnModuleInit {
  private readonly logger = new Logger(CameraSourcesService.name);

  constructor(
    @Inject(SOURCE_RUNNER) private readonly sourceRunner: ISourceRunner,
    private readonly mediaMtxService: MediaMtxService,
    private readonly repository: CameraSourcesRepository,
    private readonly rtspSourceTester: RtspSourceTesterService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.restoreActiveSources();
  }

  async startCameraSource(
    cameraId: string,
    slug: string,
    sourceType: CameraSourceType,
    options?: {
      videoKey?: string | null;
      loop?: boolean;
      rtspUrl?: string | null;
      transport?: 'TCP' | 'UDP' | null;
    },
  ): Promise<void> {
    this.logger.log(`Bắt đầu chạy nguồn phát cho camera ${slug} (${sourceType})`);

    const rtspUrl = sourceType === 'RTSP' ? options?.rtspUrl : null;
    if (
      sourceType === 'VIDEO_FILE' ||
      (rtspUrl && !this.mediaMtxService.isOwnRtspPath(slug, rtspUrl))
    ) {
      const res = await this.sourceRunner.start(
        rtspUrl
          ? { cameraId, slug, rtspUrl, transport: options?.transport ?? 'TCP' }
          : {
              cameraId,
              slug,
              videoPath: options?.videoKey ?? undefined,
              loop: options?.loop ?? true,
            },
      );

      if (res.success) {
        await this.repository.updateRuntimeStatus(cameraId, 'STARTING', res.pid);
      } else {
        await this.repository.updateRuntimeStatus(cameraId, 'FAILED', null, {
          code: res.errorCode,
          message: res.errorMessage,
        });
      }
    } else if (sourceType === 'BROWSER_WEBCAM') {
      // Khi bật camera webcam, đặt trạng thái STARTING chờ trình duyệt publish WHIP
      await this.repository.updateRuntimeStatus(cameraId, 'STARTING', null);
    } else if (sourceType === 'RTSP') {
      await this.repository.updateRuntimeStatus(cameraId, 'STARTING', null);
    }
  }

  async markCameraOnline(cameraId: string): Promise<void> {
    await this.repository.updateRuntimeStatus(cameraId, 'ONLINE');
  }

  async markCameraOffline(cameraId: string): Promise<void> {
    await this.repository.updateRuntimeStatus(cameraId, 'OFFLINE');
  }

  isSourceRunning(cameraId: string): boolean {
    return this.sourceRunner.isRunning(cameraId);
  }

  hasActiveBrowserSession(cameraId: string): boolean {
    return this.mediaMtxService.hasActiveSession(cameraId);
  }

  async markCameraFailed(cameraId: string, code: string, message: string): Promise<void> {
    await this.repository.updateRuntimeStatus(cameraId, 'FAILED', null, { code, message });
  }

  async stopCameraSource(cameraId: string): Promise<void> {
    this.logger.log(`Dừng nguồn phát cho camera ${cameraId}`);
    await this.sourceRunner.stop(cameraId);
    this.mediaMtxService.revokeBrowserSession(cameraId);
    await this.repository.updateRuntimeStatus(cameraId, 'STOPPED', null);
  }

  createBrowserSession(slug: string, cameraId?: string): BrowserSessionResult {
    return this.mediaMtxService.createBrowserSession(slug, cameraId);
  }

  createBrowserReadSession(
    slug: string,
    cameraId?: string,
    actorId?: string,
  ): BrowserReadSessionResult {
    return this.mediaMtxService.createBrowserReadSession(slug, cameraId, actorId);
  }

  revokeBrowserSession(cameraId: string): boolean {
    return this.mediaMtxService.revokeBrowserSession(cameraId);
  }

  testRtspConnection(rtspUrl: string, transport: 'TCP' | 'UDP'): Promise<RtspConnectionTestResult> {
    return this.rtspSourceTester.test(rtspUrl, transport);
  }

  async restoreActiveSources(): Promise<void> {
    try {
      const [activeVideos, activeRtsp] = await Promise.all([
        this.repository.findActiveVideoSources(),
        this.repository.findActiveRtspSources(),
      ]);

      for (const item of activeVideos) {
        await this.startCameraSource(item.cameraId, item.slug, 'VIDEO_FILE', {
          videoKey: item.videoObjectKey,
          loop: item.videoLoop,
        });
      }
      for (const item of activeRtsp) {
        if (this.mediaMtxService.isOwnRtspPath(item.slug, item.rtspUrl)) continue;
        await this.startCameraSource(item.cameraId, item.slug, 'RTSP', item);
      }
    } catch (error) {
      this.logger.error('Lỗi khi khôi phục các nguồn phát đang bật:', error);
    }
  }
}
