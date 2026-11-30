import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CamerasRepository } from '../../cameras/cameras.repository';
import {
  FallIncidentCoordinator,
  type ProcessFrameContext,
} from '../coordinator/fall-incident.coordinator';
import { unpackPoseFrameEnvelope } from '../envelope/pose-frame-envelope';

const DEFAULT_MAX_STALE_FRAME_SECONDS = 1;
const MAX_FUTURE_FRAME_SECONDS = 0.5;
const QUEUE_PER_CAMERA = 2;
const DEFAULT_MAX_CONCURRENT_CAMERAS = 2;

interface QueuedPoseFrame {
  context: ProcessFrameContext;
  frameTimestampSec: number;
  resolve: () => void;
}

@Injectable()
export class PoseFrameConsumer implements OnModuleDestroy {
  private readonly logger = new Logger(PoseFrameConsumer.name);
  private readonly isM2aEnabled: boolean;
  private readonly maxStaleFrameSeconds: number;
  private readonly maxConcurrentCameras: number;
  private readonly pending = new Map<string, QueuedPoseFrame[]>();
  private readonly running = new Set<string>();
  private stopped = false;

  constructor(
    private readonly configService: ConfigService,
    private readonly camerasRepository: CamerasRepository,
    private readonly fallIncidentCoordinator: FallIncidentCoordinator,
  ) {
    this.isM2aEnabled = this.configService.get<string>('M2A_ENABLED', 'false') === 'true';
    this.maxStaleFrameSeconds = Number(
      this.configService.get<string | number>(
        'POSE_MAX_STALE_FRAME_SECONDS',
        DEFAULT_MAX_STALE_FRAME_SECONDS,
      ),
    );
    const rawConcurrent = Number(
      this.configService.get<string | number>(
        'POSE_MAX_CONCURRENT_CAMERAS',
        DEFAULT_MAX_CONCURRENT_CAMERAS,
      ),
    );
    this.maxConcurrentCameras =
      Number.isFinite(rawConcurrent) && rawConcurrent >= 1
        ? Math.floor(rawConcurrent)
        : DEFAULT_MAX_CONCURRENT_CAMERAS;
  }

  onModuleDestroy(): void {
    this.stopped = true;
    for (const queue of this.pending.values()) {
      for (const item of queue) {
        item.resolve();
      }
    }
    this.pending.clear();
  }

  private isStaleOrFuture(frameTimestampSec: number): boolean {
    const nowSeconds = Date.now() / 1000;
    const age = nowSeconds - frameTimestampSec;
    if (
      age > this.maxStaleFrameSeconds ||
      frameTimestampSec - nowSeconds > MAX_FUTURE_FRAME_SECONDS
    ) {
      this.logger.debug(
        `Bỏ qua pose frame cũ: delay ${age.toFixed(2)}s > ${this.maxStaleFrameSeconds}s`,
      );
      return true;
    }
    return false;
  }

  /**
   * Tiếp nhận và đưa pose frame envelope từ MQTT topic frigate/camerai/pose/frames
   * vào hàng đợi tuần tự theo từng camera (giữ tối đa 2 frame mới nhất).
   */
  async handlePoseFrame(buffer: Buffer): Promise<void> {
    if (this.stopped || !this.isM2aEnabled) {
      return;
    }

    const unpacked = unpackPoseFrameEnvelope(buffer);
    if (!unpacked) {
      return;
    }

    const { header, imageBytes } = unpacked;

    // Kiểm tra độ tươi (freshness) của khung hình (bỏ qua frame cũ > threshold)
    if (this.isStaleOrFuture(header.frameTimestamp)) {
      return;
    }

    if (!header.persons || header.persons.length === 0) {
      return;
    }

    // Tra cứu camera theo slug
    const camera = await this.camerasRepository.findBySlug(header.cameraSlug);
    if (this.stopped || !camera || !camera.is_enabled || camera.ai_m2a_fall_enabled === false) {
      return;
    }

    const frameTimestamp = new Date(header.frameTimestamp * 1000);
    const context: ProcessFrameContext = {
      cameraId: camera.id,
      cameraSlug: header.cameraSlug,
      sourceSessionId: header.sourceSessionId,
      frameId: header.frameId,
      frameTimestamp,
      imageBytes,
      persons: header.persons,
    };

    return new Promise<void>((resolve) => {
      const queue = this.pending.get(header.cameraSlug) ?? [];
      queue.push({
        context,
        frameTimestampSec: header.frameTimestamp,
        resolve,
      });
      while (queue.length > QUEUE_PER_CAMERA) {
        const dropped = queue.shift();
        dropped?.resolve();
      }
      this.pending.set(header.cameraSlug, queue);
      this.pump();
    });
  }

  private pump(): void {
    for (const [cameraSlug, queue] of [...this.pending]) {
      if (this.stopped || this.running.size >= this.maxConcurrentCameras) {
        break;
      }
      if (this.running.has(cameraSlug) || queue.length === 0) {
        continue;
      }

      let nextItem: QueuedPoseFrame | undefined;
      while (queue.length > 0) {
        const candidate = queue.shift();
        if (!candidate) break;
        if (this.isStaleOrFuture(candidate.frameTimestampSec)) {
          candidate.resolve();
          continue;
        }
        nextItem = candidate;
        break;
      }

      // Xoay vòng camera cuối Map để giữ công bằng giữa nhiều camera
      this.pending.delete(cameraSlug);
      if (queue.length > 0) {
        this.pending.set(cameraSlug, queue);
      }

      if (!nextItem) {
        continue;
      }

      const item = nextItem;
      this.running.add(cameraSlug);
      void this.fallIncidentCoordinator
        .processFrame(item.context)
        .catch((error: unknown) => {
          this.logger.error(
            `Lỗi khi điều phối xử lý pose frame trên camera ${cameraSlug}: ${error instanceof Error ? error.message : String(error)}`,
          );
        })
        .finally(() => {
          this.running.delete(cameraSlug);
          if (!this.pending.get(cameraSlug)?.length) {
            this.pending.delete(cameraSlug);
          }
          item.resolve();
          this.pump();
        });
    }
  }
}
