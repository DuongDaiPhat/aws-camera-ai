import { EventEmitter } from 'events';
import { ConfigService } from '@nestjs/config';
import childProcess from 'child_process';
import {
  RtspSourceTesterService,
  type RtspProbeOutput,
} from '../../../src/camera-sources/rtsp-source-tester.service';

jest.mock('child_process');

class TestRtspSourceTesterService extends RtspSourceTesterService {
  probeOutput: RtspProbeOutput = { success: true, stderr: '' };
  capturedArgs: string[] = [];

  protected override async executeProbe(args: string[]): Promise<RtspProbeOutput> {
    this.capturedArgs = args;
    return this.probeOutput;
  }
}

describe('RtspSourceTesterService', () => {
  const configService = {
    get: jest.fn((_key: string, fallback: unknown) => fallback),
  } as unknown as ConfigService;

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('dung ffprobe voi mang argument va transport TCP', async () => {
    const service = new TestRtspSourceTesterService(configService);

    const result = await service.test('rtsp://user:secret@camera.local/live', 'TCP');

    expect(result.success).toBe(true);
    expect(service.capturedArgs).toContain('tcp');
    expect(service.capturedArgs.at(-1)).toBe('rtsp://user:secret@camera.local/live');
  });

  it('tu choi URL khong dung giao thuc RTSP va URL sai cu phap', async () => {
    const service = new TestRtspSourceTesterService(configService);

    await expect(service.test('https://camera.local/live', 'TCP')).rejects.toMatchObject({
      response: { error: { code: 'SOURCE_UNAVAILABLE' } },
    });
    await expect(service.test('not a valid url', 'TCP')).rejects.toMatchObject({
      response: { error: { code: 'SOURCE_UNAVAILABLE' } },
    });
  });

  it('tra ket qua that bai ma khong de lo credential', async () => {
    const service = new TestRtspSourceTesterService(configService);
    service.probeOutput = {
      success: false,
      stderr: 'rtsp://user:secret@camera.local/live: Connection refused',
    };

    const result = await service.test('rtsp://user:secret@camera.local/live', 'UDP');

    expect(result.success).toBe(false);
    expect(result.message).not.toContain('secret');
    expect(result.message).toContain('Không thể kết nối');
  });

  it('spawns ffprobe and handles stderr cap, close codes, spawn error, and timeout', async () => {
    jest.useFakeTimers();
    const spawnSpy = (childProcess.spawn as unknown as jest.Mock).mockReset();
    const shortConfig = {
      get: jest.fn((key: string, fallback: unknown) =>
        key === 'CAMERA_RTSP_TEST_TIMEOUT_MS' ? 100 : fallback,
      ),
    } as unknown as ConfigService;
    const service = new RtspSourceTesterService(shortConfig);

    // Case 1: stderr chunks exceeding cap + close code 0
    const proc1 = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      kill: jest.Mock;
    };
    proc1.stderr = new EventEmitter();
    proc1.kill = jest.fn();
    spawnSpy.mockReturnValueOnce(proc1 as unknown as childProcess.ChildProcess);

    const p1 = service.test('rtsp://camera.local/live', 'TCP');
    proc1.stderr.emit('data', Buffer.from('a'.repeat(2100)));
    proc1.stderr.emit('data', Buffer.from('ignored-overflow'));
    proc1.emit('close', 0);
    await expect(p1).resolves.toMatchObject({ success: true });

    // Case 2: error event then duplicate close (hits settled guard)
    const proc2 = new EventEmitter() as EventEmitter & {
      stderr: EventEmitter;
      kill: jest.Mock;
    };
    proc2.stderr = new EventEmitter();
    proc2.kill = jest.fn();
    spawnSpy.mockReturnValueOnce(proc2 as unknown as childProcess.ChildProcess);

    const p2 = service.test('rtsp://camera.local/live', 'TCP');
    proc2.emit('error', new Error('ENOENT'));
    proc2.emit('close', 1);
    await expect(p2).resolves.toMatchObject({ success: false });

    // Case 3: timeout kills ffprobe with SIGKILL
    const proc3 = new EventEmitter() as EventEmitter & {
      stderr?: EventEmitter;
      kill: jest.Mock;
    };
    proc3.kill = jest.fn();
    spawnSpy.mockReturnValueOnce(proc3 as unknown as childProcess.ChildProcess);

    const p3 = service.test('rtsps://camera.local/live', 'UDP');
    await jest.advanceTimersByTimeAsync(100);
    await expect(p3).resolves.toMatchObject({ success: false, latencyMs: null });
    expect(proc3.kill).toHaveBeenCalledWith('SIGKILL');
  });
});
