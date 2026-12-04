import { Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import type { ISourceRunner, SourceRunOptions, SourceRunResult } from './source-runner.interface';
import { readNonEmptyConfigString, readPositiveConfigNumber } from '../config/env-config';
import { MediaMtxService, SLUG_REGEX } from './media-mtx.service';

const MAX_STDERR_BYTES = 4096;
const RTSP_RETRY_LIMIT_MS = 30_000;

interface ActiveProcessInfo {
  process: ChildProcess;
  pid: number;
  slug: string;
  options: SourceRunOptions;
  stderrBuffer: string;
}

@Injectable()
export class FfmpegSourceRunnerService implements ISourceRunner, OnApplicationShutdown {
  private readonly logger = new Logger(FfmpegSourceRunnerService.name);
  private readonly activeProcesses = new Map<string, ActiveProcessInfo>();
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly retryCounters = new Map<string, number>();

  private readonly retryTimers = new Map<string, NodeJS.Timeout>();

  private readonly stopTimeoutMs: number;
  private readonly startTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly videoStoragePath: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly mediaMtxService: MediaMtxService,
  ) {
    this.stopTimeoutMs = readPositiveConfigNumber(
      this.configService,
      'CAMERA_SOURCE_STOP_TIMEOUT_MS',
      5000,
    );
    this.startTimeoutMs = readPositiveConfigNumber(
      this.configService,
      'CAMERA_SOURCE_START_TIMEOUT_MS',
      5000,
    );
    this.maxRetries = readPositiveConfigNumber(this.configService, 'CAMERA_SOURCE_MAX_RETRIES', 3);
    this.retryDelayMs = readPositiveConfigNumber(
      this.configService,
      'CAMERA_SOURCE_RETRY_DELAY_MS',
      2000,
    );
    this.videoStoragePath = path.resolve(
      readNonEmptyConfigString(this.configService, 'CAMERA_VIDEO_STORAGE_PATH', './storage/videos'),
    );

    if (!fs.existsSync(this.videoStoragePath)) {
      try {
        fs.mkdirSync(this.videoStoragePath, { recursive: true });
      } catch (err) {
        this.logger.warn(`Không thể tạo thư mục lưu trữ video ${this.videoStoragePath}:`, err);
      }
    }
  }

  start(options: SourceRunOptions): Promise<SourceRunResult> {
    return this.runInOrder(options.cameraId, () => this.startProcess(options));
  }

  private runInOrder<T>(cameraId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(cameraId);
    const next = previous ? previous.then(operation, operation) : operation();
    this.operations.set(cameraId, next);
    const finish = () => {
      if (this.operations.get(cameraId) === next) this.operations.delete(cameraId);
    };
    void next.then(finish, finish);
    return next;
  }

  private async startProcess(options: SourceRunOptions): Promise<SourceRunResult> {
    const { cameraId, slug, videoPath, loop = true } = options;

    if (!SLUG_REGEX.test(slug)) {
      return {
        success: false,
        errorCode: 'INVALID_SLUG',
        errorMessage: `Slug camera không hợp lệ: "${slug}"`,
      };
    }

    if (this.isRunning(cameraId) || this.retryTimers.has(cameraId)) {
      this.logger.warn(
        `Source runner cho camera ${slug} (${cameraId}) đang chạy, dừng trước khi chạy lại`,
      );
      await this.stopProcess(cameraId);
    }

    const outputRtspUrl = this.mediaMtxService.getPublishRtspUrl(slug);
    let args: string[];
    if (options.rtspUrl) {
      const input = URL.canParse(options.rtspUrl) ? new URL(options.rtspUrl) : null;
      if (!input || !['rtsp:', 'rtsps:'].includes(input.protocol) || !input.hostname) {
        return {
          success: false,
          errorCode: 'INVALID_RTSP_URL',
          errorMessage: 'URL RTSP không hợp lệ',
        };
      }
      args = [
        '-nostdin',
        '-rtsp_transport',
        options.transport === 'UDP' ? 'udp' : 'tcp',
        '-timeout',
        '5000000',
        '-i',
        options.rtspUrl,
        '-map',
        '0:v:0',
        '-an',
        '-c:v',
        'copy',
        '-f',
        'rtsp',
        '-rtsp_transport',
        'tcp',
        outputRtspUrl,
      ];
    } else {
      const validation = this.validateSafeVideoPath(videoPath);
      if (validation.error) return validation.error;
      args = this.buildFfmpegArgs(validation.safePath!, outputRtspUrl, loop);
    }

    this.logger.log(
      `Khởi chạy FFmpeg publisher cho camera ${slug} -> ${this.redactRtspUrl(outputRtspUrl)}`,
    );

    try {
      const child = spawn('ffmpeg', args, {
        stdio: ['ignore', 'ignore', 'pipe'],
      });

      await this.waitForSpawn(child);

      if (!child.pid) {
        return {
          success: false,
          errorCode: 'FFMPEG_START_FAILED',
          errorMessage: 'Không thể lấy PID của tiến trình FFmpeg',
        };
      }

      const processInfo: ActiveProcessInfo = {
        process: child,
        pid: child.pid,
        slug,
        options,
        stderrBuffer: '',
      };

      this.activeProcesses.set(cameraId, processInfo);
      this.setupProcessListeners(cameraId, processInfo);

      return {
        success: true,
        pid: child.pid,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'Lỗi khi khởi chạy tiến trình FFmpeg';
      this.logger.error(`Lỗi spawn FFmpeg cho camera ${slug}:`, msg);
      return {
        success: false,
        errorCode: 'FFMPEG_START_FAILED',
        errorMessage: msg,
      };
    }
  }

  private waitForSpawn(child: ChildProcess): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.removeListener('spawn', onSpawn);
        child.removeListener('error', onError);
        try {
          child.kill('SIGKILL');
        } catch {
          /* process may already have exited */
        }
        reject(new Error(`FFmpeg did not spawn within ${this.startTimeoutMs}ms`));
      }, this.startTimeoutMs);
      const onSpawn = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener('error', onError);
        resolve();
      };
      const onError = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener('spawn', onSpawn);
        reject(error);
      };
      child.once('spawn', onSpawn);
      child.once('error', onError);
    });
  }

  stop(cameraId: string): Promise<boolean> {
    return this.runInOrder(cameraId, () => this.stopProcess(cameraId));
  }

  private async stopProcess(cameraId: string): Promise<boolean> {
    const retryTimer = this.retryTimers.get(cameraId);
    if (retryTimer) {
      clearTimeout(retryTimer);
      this.retryTimers.delete(cameraId);
    }
    this.retryCounters.delete(cameraId);

    const info = this.activeProcesses.get(cameraId);
    if (!info) return false;

    this.logger.log(`Dừng tiến trình FFmpeg (PID: ${info.pid}) cho camera ${info.slug}`);
    this.activeProcesses.delete(cameraId);

    return new Promise<boolean>((resolve) => {
      let isExited = false;
      let forceKillTimer: NodeJS.Timeout | undefined;

      const timer = setTimeout(() => {
        if (!isExited) {
          this.logger.warn(`Tiến trình ${info.pid} không phản hồi SIGTERM, gửi SIGKILL`);
          try {
            info.process.kill('SIGKILL');
          } catch {
            // bỏ qua nếu process đã chết
          }
          // Đợi thêm ngắn để tiến trình OS hoàn tất thu hồi tài nguyên
          forceKillTimer = setTimeout(() => resolve(false), 500);
        }
      }, this.stopTimeoutMs);

      info.process.once('exit', () => {
        isExited = true;
        clearTimeout(timer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        resolve(true);
      });

      try {
        info.process.kill('SIGTERM');
      } catch {
        clearTimeout(timer);
        resolve(true);
      }
    });
  }

  isRunning(cameraId: string): boolean {
    const info = this.activeProcesses.get(cameraId);
    return Boolean(info && (info.process.exitCode === null || info.process.exitCode === undefined));
  }

  getPid(cameraId: string): number | undefined {
    return this.activeProcesses.get(cameraId)?.pid;
  }

  getStartTimeoutMs(): number {
    return this.startTimeoutMs;
  }

  async cleanup(): Promise<void> {
    const cameraIds = new Set([
      ...this.activeProcesses.keys(),
      ...this.retryTimers.keys(),
      ...this.operations.keys(),
    ]);
    await Promise.all(Array.from(cameraIds, (id) => this.stop(id)));
  }

  async onApplicationShutdown(): Promise<void> {
    this.logger.log('Đang dọn dẹp các tiến trình FFmpeg source runner trước khi tắt ứng dụng...');
    await this.cleanup();
  }

  private detectVideoInfo(filePath: string): {
    codec: string | null;
    width: number;
    height: number;
  } {
    try {
      const res = spawnSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-select_streams',
          'v:0',
          '-show_entries',
          'stream=codec_name,width,height',
          '-of',
          'json',
          filePath,
        ],
        { encoding: 'utf-8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      if (res.status === 0 && res.stdout) {
        const data = JSON.parse(res.stdout) as {
          streams?: Array<{ codec_name?: string; width?: number; height?: number }>;
        };
        const stream = data.streams?.[0];
        return {
          codec: stream?.codec_name?.toLowerCase() || null,
          width: Number(stream?.width) || 0,
          height: Number(stream?.height) || 0,
        };
      }
      return { codec: null, width: 0, height: 0 };
    } catch (err) {
      this.logger.warn(`Không thể phát hiện thông tin video của ${filePath} qua ffprobe:`, err);
      return { codec: null, width: 0, height: 0 };
    }
  }

  private buildFfmpegArgs(inputPath: string, outputRtspUrl: string, loop: boolean): string[] {
    const args = ['-re'];
    if (loop) {
      args.push('-stream_loop', '-1');
    }
    args.push('-i', inputPath);

    const info = this.detectVideoInfo(inputPath);
    if (info.codec === 'h264' && info.width === 1280 && info.height === 720) {
      args.push('-c:v', 'copy');
    } else {
      this.logger.log(
        `Video source (${info.codec ?? 'unknown'}, ${info.width}x${info.height}). Chuẩn hóa sang 1280x720 libx264 để khớp tỷ lệ khung hình với Frigate và WebRTC...`,
      );
      args.push(
        '-vf',
        'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-pix_fmt',
        'yuv420p',
      );
    }

    args.push('-c:a', 'aac', '-f', 'rtsp', '-rtsp_transport', 'tcp', outputRtspUrl);
    return args;
  }

  private redactRtspUrl(url: string): string {
    return url.replace(/(rtsp:\/\/)[^:/@]+:[^@/]+@/i, '$1***:***@');
  }

  private setupProcessListeners(cameraId: string, info: ActiveProcessInfo): void {
    const { process, pid, slug, options } = info;

    process.stderr?.on('data', (chunk: Buffer) => {
      if (options.rtspUrl) return;
      const remainingBytes = MAX_STDERR_BYTES - Buffer.byteLength(info.stderrBuffer);
      if (remainingBytes <= 0) return;
      const raw = chunk.toString('utf-8');
      const sanitized = raw.replace(/(rtsp:\/\/)[^:/@]+:[^@/]+@/gi, '$1***:***@');
      info.stderrBuffer += Buffer.from(sanitized).subarray(0, remainingBytes).toString('utf-8');
    });

    process.on('error', (err) => {
      this.logger.error(`Lỗi tiến trình FFmpeg (PID ${pid}, camera ${slug}):`, err);
    });

    process.on('exit', (code, signal) => {
      this.logger.log(
        `Tiến trình FFmpeg (PID ${pid}, camera ${slug}) kết thúc với code: ${code}, signal: ${signal}`,
      );

      // Nếu không còn trong activeProcesses tức là chủ động stop
      if (this.activeProcesses.get(cameraId) !== info) return;

      this.activeProcesses.delete(cameraId);

      // Xử lý crash và retry có giới hạn
      if ((options.rtspUrl || code !== 0) && signal !== 'SIGTERM' && signal !== 'SIGKILL') {
        const retries = Math.min((this.retryCounters.get(cameraId) ?? 0) + 1, this.maxRetries + 1);
        this.retryCounters.set(cameraId, retries);

        if (options.rtspUrl || retries <= this.maxRetries) {
          const delay = options.rtspUrl
            ? Math.min(this.retryDelayMs * 2 ** (retries - 1), RTSP_RETRY_LIMIT_MS)
            : this.retryDelayMs;
          this.logger.warn(
            `Luồng FFmpeg cho camera ${slug} đã đóng. Thử kết nối lại sau ${delay}ms...`,
          );
          const t = setTimeout(() => {
            this.retryTimers.delete(cameraId);
            void this.start(options);
          }, delay);
          this.retryTimers.set(cameraId, t);
        } else {
          this.logger.error(
            `FFmpeg cho camera ${slug} đã vượt quá số lần thử lại tối đa (${this.maxRetries}). Dừng khởi động lại.`,
          );
          this.retryCounters.delete(cameraId);
        }
      }
    });
  }

  private validateSafeVideoPath(videoPath?: string): {
    safePath?: string;
    error?: SourceRunResult;
  } {
    if (!videoPath) {
      return {
        error: {
          success: false,
          errorCode: 'SOURCE_NOT_CONFIGURED',
          errorMessage: 'Thiếu đường dẫn file video đầu vào',
        },
      };
    }

    const managedRoot = fs.realpathSync(this.videoStoragePath);
    const requestedPath = path.resolve(managedRoot, path.basename(videoPath));
    let resolvedFilePath: string;
    try {
      resolvedFilePath = fs.realpathSync(requestedPath);
    } catch {
      resolvedFilePath = requestedPath;
    }
    const relativePath = path.relative(managedRoot, resolvedFilePath);
    if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      return {
        error: {
          success: false,
          errorCode: 'SECURITY_VIOLATION',
          errorMessage: 'Đường dẫn file video nằm ngoài thư mục quản lý an toàn',
        },
      };
    }

    if (!fs.existsSync(resolvedFilePath)) {
      return {
        error: {
          success: false,
          errorCode: 'VIDEO_NOT_FOUND',
          errorMessage: `Không tìm thấy file video: ${path.basename(videoPath)}`,
        },
      };
    }

    return { safePath: resolvedFilePath };
  }
}
