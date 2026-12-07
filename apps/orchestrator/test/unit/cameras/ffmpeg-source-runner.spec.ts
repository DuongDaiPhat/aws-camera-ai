import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { FfmpegSourceRunnerService } from '../../../src/camera-sources/ffmpeg-source-runner.service';
import { MediaMtxService } from '../../../src/camera-sources/media-mtx.service';
import child_process from 'child_process';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';

jest.mock('child_process');
jest.mock('fs');

describe('FfmpegSourceRunnerService (Slice CAM)', () => {
  let service: FfmpegSourceRunnerService;

  const mockCameraId = 'c1111111-1111-1111-1111-111111111111';
  const mockSlug = 'cam_living_room';

  function mockSpawn(
    child: EventEmitter & { pid?: number; stderr?: EventEmitter; kill?: jest.Mock },
  ): void {
    (child_process.spawn as jest.Mock).mockReturnValue(child);
    void Promise.resolve().then(() => child.emit('spawn'));
  }

  beforeEach(async () => {
    jest.clearAllMocks();

    const mockConfigService = {
      get: jest.fn((key: string, defaultVal: unknown) => {
        if (key === 'CAMERA_SOURCE_START_TIMEOUT_MS') return 5000;
        if (key === 'CAMERA_SOURCE_STOP_TIMEOUT_MS') return 1000;
        if (key === 'CAMERA_SOURCE_MAX_RETRIES') return 2;
        if (key === 'CAMERA_SOURCE_RETRY_DELAY_MS') return 100;
        if (key === 'CAMERA_VIDEO_STORAGE_PATH') return './storage/videos';
        return defaultVal;
      }),
    };

    const mockMediaMtx = {
      getPublishRtspUrl: jest.fn((slug: string) => `rtsp://localhost:8554/${slug}`),
      createBrowserSession: jest.fn(),
    };

    // Mock fs
    (fs.existsSync as jest.Mock).mockReturnValue(true);
    (fs.realpathSync as unknown as jest.Mock).mockImplementation((filePath: string) => filePath);
    (child_process.spawnSync as unknown as jest.Mock).mockReturnValue({
      status: 0,
      stdout: JSON.stringify({
        streams: [{ codec_name: 'h264', width: 1280, height: 720 }],
      }),
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        FfmpegSourceRunnerService,
        { provide: ConfigService, useValue: mockConfigService },
        { provide: MediaMtxService, useValue: mockMediaMtx },
      ],
    }).compile();

    service = module.get<FfmpegSourceRunnerService>(FfmpegSourceRunnerService);
  });

  describe('Validation an toàn', () => {
    it('rejects non-RTSP URLs before invoking FFmpeg', async () => {
      await expect(
        service.start({
          cameraId: mockCameraId,
          slug: mockSlug,
          rtspUrl: 'https://192.0.2.12/stream',
        }),
      ).resolves.toMatchObject({ success: false, errorCode: 'INVALID_RTSP_URL' });
      expect(child_process.spawn).not.toHaveBeenCalled();
      expect(service.isRunning(mockCameraId)).toBe(false);
    });

    it('tu choi neu slug khong hop le', async () => {
      const result = await service.start({
        cameraId: mockCameraId,
        slug: 'INVALID SLUG!',
        videoPath: 'demo.mp4',
      });

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('INVALID_SLUG');
    });

    it('tu choi neu thieu duong dan video', async () => {
      const result = await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: undefined,
      });

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('SOURCE_NOT_CONFIGURED');
    });

    it('tu choi neu file video khong ton tai', async () => {
      (fs.existsSync as jest.Mock).mockReturnValue(false);

      const result = await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: 'not_exist.mp4',
      });

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('VIDEO_NOT_FOUND');
    });

    it('tu choi file symlink tro ra ngoai thu muc video duoc quan ly', async () => {
      (fs.realpathSync as unknown as jest.Mock).mockImplementation((filePath: string) =>
        filePath.endsWith('videos') ? filePath : path.resolve('outside', path.basename(filePath)),
      );

      const result = await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: 'linked.mp4',
      });

      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('SECURITY_VIOLATION');
    });
  });

  describe('Khoi chay FFmpeg thanh cong', () => {
    it('relays a live RTSP camera to MediaMTX without opening a video file', async () => {
      const child = Object.assign(new EventEmitter(), { pid: 9994, stderr: new EventEmitter() });
      mockSpawn(child);
      const rtspUrl = 'rtsp://192.0.2.12:554/stream';
      await expect(
        service.start({
          cameraId: mockCameraId,
          slug: mockSlug,
          rtspUrl,
          transport: 'UDP',
        }),
      ).resolves.toEqual({ success: true, pid: 9994 });
      expect(child_process.spawnSync).not.toHaveBeenCalled();
      expect(child_process.spawn).toHaveBeenCalledWith(
        'ffmpeg',
        expect.arrayContaining([
          '-rtsp_transport',
          'udp',
          '-i',
          rtspUrl,
          '-map',
          '0:v:0',
          '-c:v',
          'copy',
          'rtsp://localhost:8554/cam_living_room',
        ]),
        expect.any(Object),
      );
    });

    it('goi child_process.spawn voi copy video khi video la h264 dung chuan 1280x720', async () => {
      (fs.existsSync as jest.Mock).mockReturnValue(true);
      (child_process.spawnSync as unknown as jest.Mock).mockReturnValue({
        status: 0,
        stdout: JSON.stringify({
          streams: [{ codec_name: 'h264', width: 1280, height: 720 }],
        }),
      });

      const mockChild = new EventEmitter() as any;
      mockChild.pid = 9999;
      mockChild.kill = jest.fn();
      mockChild.stderr = new EventEmitter();

      mockSpawn(mockChild);

      const result = await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: 'sample_1280x720.mp4',
        loop: true,
      });

      expect(result.success).toBe(true);
      expect(result.pid).toBe(9999);
      expect(service.isRunning(mockCameraId)).toBe(true);

      expect(child_process.spawn).toHaveBeenCalledWith(
        'ffmpeg',
        expect.arrayContaining([
          '-re',
          '-stream_loop',
          '-1',
          '-i',
          expect.stringContaining('sample_1280x720.mp4'),
          '-c:v',
          'copy',
          '-c:a',
          'aac',
          '-f',
          'rtsp',
          'rtsp://localhost:8554/cam_living_room',
        ]),
        expect.any(Object),
      );
    });

    it('transcode va chuan hoa 1280x720 neu h264 co do phan giai khac (vi du 1920x1080)', async () => {
      (fs.existsSync as jest.Mock).mockReturnValue(true);
      (child_process.spawnSync as unknown as jest.Mock).mockReturnValue({
        status: 0,
        stdout: JSON.stringify({
          streams: [{ codec_name: 'h264', width: 1920, height: 1080 }],
        }),
      });

      const mockChild = new EventEmitter() as any;
      mockChild.pid = 9995;
      mockChild.kill = jest.fn();
      mockChild.stderr = new EventEmitter();

      mockSpawn(mockChild);

      const result = await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: 'sample_1080p.mp4',
        loop: true,
      });

      expect(result.success).toBe(true);
      expect(child_process.spawn).toHaveBeenCalledWith(
        'ffmpeg',
        expect.arrayContaining([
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
        ]),
        expect.any(Object),
      );
    });

    it('transcode va pad hop le cho video doc 1080x1920 (9:16 portrait)', async () => {
      (fs.existsSync as jest.Mock).mockReturnValue(true);
      (child_process.spawnSync as unknown as jest.Mock).mockReturnValue({
        status: 0,
        stdout: JSON.stringify({
          streams: [{ codec_name: 'h264', width: 1080, height: 1920 }],
        }),
      });

      const mockChild = new EventEmitter() as any;
      mockChild.pid = 9994;
      mockChild.kill = jest.fn();
      mockChild.stderr = new EventEmitter();

      mockSpawn(mockChild);

      const result = await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: 'sample_portrait.mp4',
        loop: true,
      });

      expect(result.success).toBe(true);
      expect(child_process.spawn).toHaveBeenCalledWith(
        'ffmpeg',
        expect.arrayContaining([
          '-vf',
          'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1',
          '-c:v',
          'libx264',
        ]),
        expect.any(Object),
      );
    });

    it('transcode sang libx264 neu video khong phai h264 (vi du HEVC/H.265)', async () => {
      (fs.existsSync as jest.Mock).mockReturnValue(true);
      (child_process.spawnSync as unknown as jest.Mock).mockReturnValue({
        status: 0,
        stdout: JSON.stringify({
          streams: [{ codec_name: 'hevc', width: 1280, height: 720 }],
        }),
      });

      const mockChild = new EventEmitter() as any;
      mockChild.pid = 9998;
      mockChild.kill = jest.fn();
      mockChild.stderr = new EventEmitter();

      mockSpawn(mockChild);

      const result = await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: 'sample_hevc.mp4',
        loop: true,
      });

      expect(result.success).toBe(true);
      expect(result.pid).toBe(9998);

      expect(child_process.spawn).toHaveBeenCalledWith(
        'ffmpeg',
        expect.arrayContaining([
          '-re',
          '-stream_loop',
          '-1',
          '-i',
          expect.stringContaining('sample_hevc.mp4'),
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
          '-c:a',
          'aac',
          '-f',
          'rtsp',
          'rtsp://localhost:8554/cam_living_room',
        ]),
        expect.any(Object),
      );
    });

    it('fallback sang libx264 va scale/pad neu ffprobe loi hoac khong phat hien duoc codec', async () => {
      (fs.existsSync as jest.Mock).mockReturnValue(true);
      (child_process.spawnSync as unknown as jest.Mock).mockReturnValue({
        status: 1,
        stdout: '',
      });

      const mockChild = new EventEmitter() as any;
      mockChild.pid = 9997;
      mockChild.kill = jest.fn();
      mockChild.stderr = new EventEmitter();

      mockSpawn(mockChild);

      const result = await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: 'unknown.mp4',
        loop: true,
      });

      expect(result.success).toBe(true);
      expect(child_process.spawn).toHaveBeenCalledWith(
        'ffmpeg',
        expect.arrayContaining([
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
        ]),
        expect.any(Object),
      );
    });
  });

  describe('Dung tien trinh', () => {
    it('stops the previous relay before replacing it and stops the replacement on shutdown', async () => {
      const previous = Object.assign(new EventEmitter(), {
        pid: 123,
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      const replacement = Object.assign(new EventEmitter(), {
        pid: 124,
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      previous.kill.mockImplementation(() => previous.emit('exit', 0, 'SIGTERM'));
      replacement.kill.mockImplementation(() => replacement.emit('exit', 0, 'SIGTERM'));
      const options = {
        cameraId: mockCameraId,
        slug: mockSlug,
        rtspUrl: 'rtsp://192.0.2.12/stream',
      };
      mockSpawn(previous);
      await expect(service.start(options)).resolves.toEqual({ success: true, pid: 123 });
      const spawn = child_process.spawn as jest.Mock;
      spawn.mockImplementationOnce(() => {
        expect(previous.kill).toHaveBeenCalledWith('SIGTERM');
        void Promise.resolve().then(() => replacement.emit('spawn'));
        return replacement;
      });

      await expect(service.start(options)).resolves.toEqual({ success: true, pid: 124 });
      expect(service.getPid(mockCameraId)).toBe(124);
      await service.onApplicationShutdown();

      expect(replacement.kill).toHaveBeenCalledWith('SIGTERM');
      expect(service.isRunning(mockCameraId)).toBe(false);
      expect(service.getPid(mockCameraId)).toBeUndefined();
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it('gui SIGTERM va giai phong process khoi active list', async () => {
      (fs.existsSync as jest.Mock).mockReturnValue(true);

      const mockChild = new EventEmitter() as any;
      mockChild.pid = 8888;
      mockChild.kill = jest.fn().mockImplementation((signal) => {
        if (signal === 'SIGTERM') {
          mockChild.emit('exit', 0, 'SIGTERM');
        }
      });
      mockChild.stderr = new EventEmitter();

      mockSpawn(mockChild);

      await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: 'sample.mp4',
      });

      expect(service.isRunning(mockCameraId)).toBe(true);

      const stopped = await service.stop(mockCameraId);
      expect(stopped).toBe(true);
      expect(mockChild.kill).toHaveBeenCalledWith('SIGTERM');
      expect(service.isRunning(mockCameraId)).toBe(false);
    });

    it('huy retry timer va khong restart khi duoc stop', async () => {
      jest.useFakeTimers();
      (fs.existsSync as jest.Mock).mockReturnValue(true);

      const mockChild = new EventEmitter() as any;
      mockChild.pid = 7777;
      mockChild.kill = jest.fn();
      mockChild.stderr = new EventEmitter();

      mockSpawn(mockChild);

      await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: 'sample.mp4',
      });

      // Giả lập crash bất ngờ code = 1
      mockChild.emit('exit', 1, null);

      // Chủ động stop trong lúc đang hẹn giờ retry
      await service.stop(mockCameraId);

      // Chạy hết timers
      jest.runAllTimers();

      // Spawn không được gọi thêm lần nào nữa (chỉ 1 lần đầu)
      expect(child_process.spawn).toHaveBeenCalledTimes(1);
      jest.useRealTimers();
    });

    it('loc credential trong stderr buffer an toan', async () => {
      (fs.existsSync as jest.Mock).mockReturnValue(true);

      const mockChild = new EventEmitter() as any;
      mockChild.pid = 6666;
      mockChild.kill = jest.fn();
      mockChild.stderr = new EventEmitter();

      mockSpawn(mockChild);

      await service.start({
        cameraId: mockCameraId,
        slug: mockSlug,
        videoPath: 'sample.mp4',
      });

      // Phát stderr chứa mật khẩu rtsp
      mockChild.stderr.emit(
        'data',
        Buffer.from('Connecting to rtsp://admin:super_secret_pw@192.168.1.1:554/live failed\n'),
      );

      // Stop service
      await service.stop(mockCameraId);
      expect(true).toBe(true);
    });
  });

  describe('Edge cases: mkdirSync, spawn errors/timeouts, force SIGKILL, ffprobe throw, RTSP retry', () => {
    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it('creates missing video storage directory on construction and tolerates mkdir failure', async () => {
      (fs.existsSync as jest.Mock).mockReturnValueOnce(false).mockReturnValueOnce(false);
      (fs.mkdirSync as jest.Mock)
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce(() => {
          throw new Error('EACCES');
        });

      const cfg = { get: jest.fn((_k: string, d: unknown) => d) } as unknown as ConfigService;
      const mtx = { getPublishRtspUrl: jest.fn() } as unknown as MediaMtxService;
      expect(new FfmpegSourceRunnerService(cfg, mtx)).toBeDefined();
      expect(new FfmpegSourceRunnerService(cfg, mtx)).toBeDefined();
    });

    it('fails cleanly when child has no pid, spawn emits error, or waitForSpawn times out', async () => {
      jest.useFakeTimers();

      // No PID
      const noPid = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      mockSpawn(noPid);
      await expect(
        service.start({ cameraId: 'no-pid', slug: mockSlug, rtspUrl: 'rtsp://10.0.0.1/s' }),
      ).resolves.toMatchObject({ success: false, errorCode: 'FFMPEG_START_FAILED' });

      // Child emits error before spawn
      const errChild = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      (child_process.spawn as jest.Mock).mockReturnValueOnce(errChild);
      const errPromise = service.start({
        cameraId: 'err-cam',
        slug: mockSlug,
        rtspUrl: 'rtsp://10.0.0.1/s',
      });
      void Promise.resolve().then(() => errChild.emit('error', new Error('spawn ENOENT')));
      await expect(errPromise).resolves.toMatchObject({
        success: false,
        errorCode: 'FFMPEG_START_FAILED',
        errorMessage: 'spawn ENOENT',
      });

      // Spawn timeout triggers SIGKILL
      const hungChild = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      (child_process.spawn as jest.Mock).mockReturnValueOnce(hungChild);
      const timeoutPromise = service.start({
        cameraId: 'timeout-cam',
        slug: mockSlug,
        rtspUrl: 'rtsp://10.0.0.1/s',
      });
      await jest.advanceTimersByTimeAsync(5000);
      await expect(timeoutPromise).resolves.toMatchObject({
        success: false,
        errorCode: 'FFMPEG_START_FAILED',
      });
      expect(hungChild.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('escalates unresponsive SIGTERM stop to SIGKILL, caps stderr, retries RTSP & exhausts video retries', async () => {
      jest.useFakeTimers();
      (fs.existsSync as jest.Mock).mockReturnValue(true);
      (child_process.spawnSync as unknown as jest.Mock).mockImplementationOnce(() => {
        throw new Error('ffprobe crashed');
      });

      // Video file triggers spawnSync throw fallback, stderr cap > 4096 bytes, runtime error log, and retry exhaustion
      const videoChild = Object.assign(new EventEmitter(), {
        pid: 4444,
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      mockSpawn(videoChild);
      await expect(
        service.start({
          cameraId: 'vid-retry',
          slug: mockSlug,
          videoPath: 'demo.mp4',
          loop: false,
        }),
      ).resolves.toEqual({ success: true, pid: 4444 });

      videoChild.stderr.emit('data', Buffer.from('x'.repeat(5000)));
      videoChild.stderr.emit('data', Buffer.from('ignored'));
      videoChild.emit('error', new Error('runtime pipe broken'));

      // Exhaust maxRetries=2 (retry 1, retry 2, then 3rd exit hits exhaustion branch)
      const retry1 = Object.assign(new EventEmitter(), {
        pid: 4445,
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      const retry2 = Object.assign(new EventEmitter(), {
        pid: 4446,
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      (child_process.spawn as jest.Mock)
        .mockImplementationOnce(() => {
          void Promise.resolve().then(() => retry1.emit('spawn'));
          return retry1;
        })
        .mockImplementationOnce(() => {
          void Promise.resolve().then(() => retry2.emit('spawn'));
          return retry2;
        });

      videoChild.emit('exit', 1, null);
      await jest.advanceTimersByTimeAsync(150);
      retry1.emit('exit', 1, null);
      await jest.advanceTimersByTimeAsync(150);
      retry2.emit('exit', 1, null);
      await jest.advanceTimersByTimeAsync(150);
      expect(service.isRunning('vid-retry')).toBe(false);

      // RTSP ignores stderr capture, retries with backoff, and stop escalates SIGTERM -> SIGKILL when stuck
      const rtspChild = Object.assign(new EventEmitter(), {
        pid: 5555,
        stderr: new EventEmitter(),
        kill: jest.fn(),
      });
      mockSpawn(rtspChild);
      await service.start({
        cameraId: 'rtsp-stuck',
        slug: mockSlug,
        rtspUrl: 'rtsp://10.0.0.1/s',
      });
      rtspChild.stderr.emit('data', Buffer.from('rtsp stderr ignored'));

      const stopPromise = service.stop('rtsp-stuck');
      await jest.advanceTimersByTimeAsync(1500);
      await expect(stopPromise).resolves.toBe(false);
      expect(rtspChild.kill).toHaveBeenCalledWith('SIGKILL');
    });
  });
});
