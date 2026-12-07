import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { ConfigService } from '@nestjs/config';
import { spawn } from 'node:child_process';
import { FfmpegAlertImageRenderer } from '../../../src/notifications/ffmpeg-alert-image.renderer';

jest.mock('node:child_process', () => ({
  spawn: jest.fn(),
}));
jest.mock('../../../src/notifications/fire-image-evidence', () => ({
  fireImageDetections: jest.fn((meta: unknown) =>
    meta && typeof meta === 'object' && 'detections' in meta
      ? (meta as { detections: unknown[] }).detections
      : [],
  ),
  fireBoxFilter: jest.fn(() => 'drawbox=x=10:y=10:w=50:h=50:color=red:t=5'),
}));

const spawnMock = spawn as jest.MockedFunction<typeof spawn>;

function makeFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: jest.Mock;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = jest.fn();
  return child;
}

const VALID_FIRE_META = {
  detections: [{ label: 'fire', confidence: 0.9, bbox: [0.1, 0.2, 0.4, 0.5] }],
};

describe('FfmpegAlertImageRenderer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects invalid non-positive config values', () => {
    const bad = new ConfigService({ TELEGRAM_IMAGE_RENDER_TIMEOUT_MS: '0' });
    expect(() => new FfmpegAlertImageRenderer(bad)).toThrow(
      'Invalid TELEGRAM_IMAGE_RENDER_TIMEOUT_MS',
    );
  });

  it('returns null without spawning ffmpeg when metadata has no fire detections', async () => {
    const renderer = new FfmpegAlertImageRenderer(new ConfigService());
    expect(await renderer.render(Buffer.from([0xff, 0xd8]), {})).toBeNull();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('renders annotated JPEG buffer when ffmpeg exits with code 0 and valid JPEG magic bytes', async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);

    const renderer = new FfmpegAlertImageRenderer(new ConfigService());
    const promise = renderer.render(Buffer.from([0xff, 0xd8, 0xff, 0xe0]), VALID_FIRE_META);

    const outJpeg = Buffer.from([0xff, 0xd8, 0x00, 0x01, 0xff, 0xd9]);
    child.stdout.emit('data', outJpeg);
    child.emit('close', 0);

    await expect(promise).resolves.toEqual(outJpeg);
  });

  it('rejects when ffmpeg exits non-zero or produces non-JPEG output', async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);

    const renderer = new FfmpegAlertImageRenderer(new ConfigService());
    const promise = renderer.render(Buffer.from([0xff, 0xd8]), VALID_FIRE_META);

    child.stdout.emit('data', Buffer.from([0x00, 0x00, 0x00, 0x00]));
    child.emit('close', 1);

    await expect(promise).rejects.toThrow('Fire image annotation failed');
  });

  it('rejects when ffmpeg emits spawn error', async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);

    const renderer = new FfmpegAlertImageRenderer(new ConfigService());
    const promise = renderer.render(Buffer.from([0xff, 0xd8]), VALID_FIRE_META);

    child.emit('error', new Error('ENOENT'));
    await expect(promise).rejects.toThrow('Fire image renderer unavailable');
  });

  it('kills ffmpeg and rejects when output exceeds maxBytes', async () => {
    const child = makeFakeChild();
    spawnMock.mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);

    const renderer = new FfmpegAlertImageRenderer(
      new ConfigService({ TELEGRAM_IMAGE_RENDER_MAX_BYTES: '4' }),
    );
    const promise = renderer.render(Buffer.from([0xff, 0xd8]), VALID_FIRE_META);

    child.stdout.emit('data', Buffer.alloc(8, 0xff));
    await expect(promise).rejects.toThrow('Fire annotation output exceeds byte budget');
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('kills ffmpeg and rejects when render exceeds timeoutMs', async () => {
    jest.useFakeTimers();
    try {
      const child = makeFakeChild();
      spawnMock.mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);

      const renderer = new FfmpegAlertImageRenderer(
        new ConfigService({ TELEGRAM_IMAGE_RENDER_TIMEOUT_MS: '50' }),
      );
      const promise = renderer.render(Buffer.from([0xff, 0xd8]), VALID_FIRE_META);

      jest.advanceTimersByTime(60);
      await expect(promise).rejects.toThrow('Fire image annotation timed out');
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    } finally {
      jest.useRealTimers();
    }
  });
});
