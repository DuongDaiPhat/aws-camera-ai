import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ConfigService } from '@nestjs/config';
import {
  GenericContainer,
  Network,
  Wait,
  type StartedNetwork,
  type StartedTestContainer,
} from 'testcontainers';
import YAML from 'yaml';
import { RtspSourceTesterService } from '../../../src/camera-sources/rtsp-source-tester.service';
import { FrigateClientService } from '../../../src/frigate/frigate-client.service';

const run = promisify(execFile);
const suite = process.env.PDA_RTSP_INTEGRATION === '1' ? describe : describe.skip;
const winIt = process.platform === 'win32' ? it : it.skip;
const slug = 'pda_rtsp';
const controlSlug = 'pda_rtsp_control';
const personSlug = 'pda_rtsp_person';
const personFixturePath = resolve(
  __dirname,
  '../../../../../docs/test/FACE_BEST_SHOT_2026-11-23/live/crops/known_face_and_stranger-1795369117.393414-xaivlv.png',
);

interface CaptureResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

interface DshowVideoDevices {
  active: string[];
  disconnected: string[];
}

interface FrigateEventItem {
  id?: string;
  camera?: string;
  label?: string;
}

async function runCapture(
  command: string,
  args: string[],
  timeoutMs = 15_000,
): Promise<CaptureResult> {
  return new Promise((resolveCapture) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (result: CaptureResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveCapture(result);
    };

    const timer = setTimeout(() => {
      child.kill();
      finish({ exitCode: -1, stdout, stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms` });
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      finish({ exitCode: -1, stdout, stderr: `${stderr}\n${err.message}` });
    });
    child.once('close', (code) => {
      finish({ exitCode: code, stdout, stderr });
    });
  });
}

function buildDshowRtspArgs(device: string, targetUrl: string, logErrorOnly = false): string[] {
  return [
    '-nostdin',
    '-hide_banner',
    ...(logErrorOnly ? ['-loglevel', 'error'] : []),
    '-f',
    'dshow',
    '-video_size',
    '640x480',
    '-framerate',
    '30',
    '-i',
    `video=${device}`,
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-tune',
    'zerolatency',
    '-g',
    '10',
    '-pix_fmt',
    'yuv420p',
    '-r',
    '10',
    '-rtsp_transport',
    'tcp',
    '-f',
    'rtsp',
    targetUrl,
  ];
}

async function listDshowVideoDevices(): Promise<DshowVideoDevices> {
  const result = await runCapture('ffmpeg', [
    '-hide_banner',
    '-list_devices',
    'true',
    '-f',
    'dshow',
    '-i',
    'dummy',
  ]);
  const active: string[] = [];
  const disconnected: string[] = [];
  const combined = `${result.stdout}\n${result.stderr}`;
  for (const rawLine of combined.split(/\r?\n/)) {
    const match = /"([^"]+)"\s+\((video|none)\)\s*$/.exec(rawLine.trim());
    if (!match) continue;
    if (match[2] === 'video') active.push(match[1]);
    else disconnected.push(match[1]);
  }
  return { active, disconnected };
}

async function waitFor(
  check: () => Promise<boolean>,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

suite('PDA FFmpeg → MediaMTX → Frigate integration', () => {
  jest.setTimeout(180_000);
  let network: StartedNetwork | undefined;
  let media: StartedTestContainer | undefined;
  let frigate: StartedTestContainer | undefined;
  let publisher: ChildProcess | undefined;
  let controlPublisher: ChildProcess | undefined;
  let personPublisher: ChildProcess | undefined;
  let rtsp: string;
  let frigateUrl: string;
  let detector: FrigateClientService;
  const tester = new RtspSourceTesterService(
    new ConfigService({ CAMERA_RTSP_TEST_TIMEOUT_MS: 12000 }),
  );

  const isReceiving = (name: string) => detector.isCameraReceivingFrames(name).catch(() => false);

  async function startPublisher(name: string): Promise<ChildProcess> {
    const process = spawn(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-re',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=size=320x240:rate=5',
        '-an',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-g',
        '5',
        '-pix_fmt',
        'yuv420p',
        '-rtsp_transport',
        'tcp',
        '-f',
        'rtsp',
        `${rtsp}/${name}`,
      ],
      { stdio: 'ignore' },
    );
    await once(process, 'spawn');
    return process;
  }

  async function startPersonPublisher(name: string): Promise<ChildProcess> {
    await access(personFixturePath);
    const proc = spawn(
      'ffmpeg',
      [
        '-nostdin',
        '-hide_banner',
        '-loglevel',
        'error',
        '-re',
        '-f',
        'lavfi',
        '-i',
        'color=c=gray:s=640x480:r=5',
        '-loop',
        '1',
        '-i',
        personFixturePath,
        '-filter_complex',
        "[1:v]scale=-1:420[p];[0:v][p]overlay=x='if(lt(mod(t,8),4),120,120+80*sin(2*PI*(t-4)/4))':y=30",
        '-an',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-tune',
        'zerolatency',
        '-g',
        '5',
        '-pix_fmt',
        'yuv420p',
        '-rtsp_transport',
        'tcp',
        '-f',
        'rtsp',
        `${rtsp}/${name}`,
      ],
      { stdio: 'ignore' },
    );
    await once(proc, 'spawn');
    return proc;
  }

  async function stopPublisher(process?: ChildProcess): Promise<void> {
    if (!process || process.exitCode !== null || process.signalCode !== null) return;
    const stopped = once(process, 'exit');
    process.kill();
    await stopped;
  }

  beforeAll(async () => {
    await run('ffmpeg', ['-version'], { timeout: 10_000 });
    await run('ffprobe', ['-version'], { timeout: 10_000 });
    network = await new Network().start();
    media = await new GenericContainer(
      'bluenviron/mediamtx@sha256:19fddade8d6110a3d718ac0045681fbeba344ae563a066205fe5929a87f7582f',
    )
      .withNetwork(network)
      .withNetworkAliases('mediamtx')
      .withEnvironment({ MTX_RTSPTRANSPORTS: 'tcp' })
      .withExposedPorts(8554)
      .withWaitStrategy(Wait.forLogMessage(/\[RTSP\] started with listeners/))
      .start();
    rtsp = `rtsp://${media.getHost()}:${media.getMappedPort(8554)}`;
    publisher = await startPublisher(slug);
    controlPublisher = await startPublisher(controlSlug);
    personPublisher = await startPersonPublisher(personSlug);
    await waitFor(
      async () => (await tester.test(`${rtsp}/${slug}`, 'TCP')).success,
      'FFmpeg publisher',
    );
    await waitFor(
      async () => (await tester.test(`${rtsp}/${personSlug}`, 'TCP')).success,
      'FFmpeg person publisher',
    );

    const example = YAML.parse(
      await readFile(resolve(__dirname, '../../../../../infra/frigate/config.example.yml'), 'utf8'),
    );
    const camera = (name: string) => ({
      enabled: true,
      detect: { enabled: false, width: 320, height: 240, fps: 5 },
      ffmpeg: { inputs: [{ path: `rtsp://mediamtx:8554/${name}`, roles: ['detect'] }] },
    });
    const config = YAML.stringify({
      ...example,
      database: { path: '/config/frigate.db' },
      auth: { enabled: false },
      mqtt: { enabled: false },
      record: { enabled: false },
      snapshots: { enabled: false },
      ffmpeg: { input_args: 'preset-rtsp-restream' },
      cameras: {
        [slug]: camera(slug),
        [controlSlug]: camera(controlSlug),
        [personSlug]: {
          enabled: true,
          snapshots: { enabled: true },
          detect: {
            enabled: true,
            width: 640,
            height: 480,
            fps: 5,
            min_initialized: 3,
            max_disappeared: 25,
          },
          objects: { track: ['person'] },
          ffmpeg: { inputs: [{ path: `rtsp://mediamtx:8554/${personSlug}`, roles: ['detect'] }] },
        },
      },
      logger: { default: 'warning' },
    });
    frigate = await new GenericContainer('ghcr.io/blakeblackshear/frigate:0.18.0')
      .withNetwork(network)
      .withSharedMemorySize(128 * 1024 * 1024)
      .withExposedPorts(5000)
      .withCopyContentToContainer([{ content: config, target: '/config/config.yml' }])
      .withWaitStrategy(Wait.forHttp('/api/stats', 5000))
      .withStartupTimeout(100_000)
      .start();
    frigateUrl = `http://${frigate.getHost()}:${frigate.getMappedPort(5000)}`;
    detector = new FrigateClientService(
      new ConfigService({
        FRIGATE_URL: frigateUrl,
      }),
    );
  });

  afterAll(async () => {
    try {
      await Promise.all([
        stopPublisher(publisher),
        stopPublisher(controlPublisher),
        stopPublisher(personPublisher),
      ]);
    } finally {
      try {
        await Promise.all([frigate?.stop(), media?.stop()]);
      } finally {
        await network?.stop();
      }
    }
  });

  it('PDA-RTSP-001 PDA-RTSP-005 reads the expected H.264 video from MediaMTX via FFprobe', async () => {
    const { stdout } = await run(
      'ffprobe',
      [
        '-v',
        'error',
        '-rtsp_transport',
        'tcp',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=codec_name,width,height',
        '-of',
        'json',
        `${rtsp}/${slug}`,
      ],
      { timeout: 12_000 },
    );
    expect(JSON.parse(stdout)).toMatchObject({
      streams: [{ codec_name: 'h264', width: 320, height: 240 }],
    });
  });

  it('PDA-RTSP-005-02 PDA-CAM-010 distinguishes an unpublished path from a reachable RTSP source', async () => {
    expect(await tester.test(`${rtsp}/pda_unpublished`, 'TCP')).toMatchObject({
      success: false,
      latencyMs: null,
    });
    expect(await tester.test(`${rtsp}/${slug}`, 'TCP')).toMatchObject({
      success: true,
      latencyMs: expect.any(Number),
    });
  });

  it('PDA-RTSP-002-02 receives real camera frames with detection disabled', async () => {
    await waitFor(() => isReceiving(slug), 'Frigate input frames');
    expect(await isReceiving(slug)).toBe(true);
  });

  it('PDA-RTSP-002 receives real camera frames with detector enabled and detects person in Frigate', async () => {
    await waitFor(() => isReceiving(personSlug), 'Frigate person camera input frames', 45_000);
    const statsRes = await fetch(`${frigateUrl}/api/stats`, { signal: AbortSignal.timeout(5_000) });
    expect(statsRes.ok).toBe(true);
    const stats = (await statsRes.json()) as {
      cameras?: Record<string, { camera_fps?: number }>;
    };
    expect(stats.cameras?.[personSlug]?.camera_fps ?? 0).toBeGreaterThan(0);

    let matchedEvents: FrigateEventItem[] = [];
    await waitFor(
      async () => {
        const res = await fetch(
          `${frigateUrl}/api/events?camera=${personSlug}&label=person&limit=5`,
          { signal: AbortSignal.timeout(5_000) },
        );
        if (!res.ok) return false;
        const events = (await res.json()) as FrigateEventItem[];
        matchedEvents = events.filter((e) => e.camera === personSlug && e.label === 'person');
        return matchedEvents.length > 0;
      },
      'Frigate person detection event',
      60_000,
    );
    expect(matchedEvents.length).toBeGreaterThan(0);
  });

  it('PDA-RTSP-006 resumes a disconnected publisher without interrupting the control camera', async () => {
    await waitFor(() => isReceiving(controlSlug), 'Frigate control input');
    await stopPublisher(publisher);
    await waitFor(
      async () => !(await isReceiving(slug)),
      'Frigate to detect an offline source',
      65_000,
    );
    expect(await isReceiving(controlSlug)).toBe(true);
    publisher = await startPublisher(slug);
    await waitFor(() => isReceiving(slug), 'Frigate input after re-publishing', 50_000);
    expect(await isReceiving(controlSlug)).toBe(true);
  });

  it('PDA-RTSP-007 recovers Frigate after restarting MediaMTX and its publishers', async () => {
    await media!.restart();
    rtsp = `rtsp://${media!.getHost()}:${media!.getMappedPort(8554)}`;
    await Promise.all([stopPublisher(publisher), stopPublisher(controlPublisher)]);
    await waitFor(
      async () => !(await isReceiving(slug)),
      'Frigate to observe the stopped publisher',
      65_000,
    );
    publisher = await startPublisher(slug);
    controlPublisher = await startPublisher(controlSlug);
    await waitFor(() => isReceiving(slug), 'Frigate after MediaMTX restart', 45_000);
    await waitFor(() => isReceiving(controlSlug), 'Frigate control after MediaMTX restart', 45_000);
  });

  winIt('PDA-RTSP-003 fails clearly when DirectShow video device name does not exist', async () => {
    const result = await runCapture('ffmpeg', [
      '-nostdin',
      '-hide_banner',
      '-f',
      'dshow',
      '-i',
      'video=__nonexistent_pda_rtsp_003__',
      '-t',
      '2',
      '-f',
      'rtsp',
      `${rtsp}/pda_dshow_missing`,
    ]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toMatch(/Could not find video device/i);
    expect(await tester.test(`${rtsp}/pda_dshow_missing`, 'TCP')).toMatchObject({
      success: false,
    });
  });

  winIt(
    'PDA-RTSP-004 rejects concurrent capture when webcam is busy and publishes H.264 once released',
    async () => {
      const { active } = await listDshowVideoDevices();
      const device = active[0];
      if (!device) {
        console.warn('Skipping PDA-RTSP-004: no active DirectShow (video) device found on host.');
        return;
      }

      let holder: ChildProcess | undefined;
      let dshowPublisher: ChildProcess | undefined;
      try {
        holder = spawn(
          'ffmpeg',
          [
            '-nostdin',
            '-hide_banner',
            '-loglevel',
            'error',
            '-f',
            'dshow',
            '-video_size',
            '640x480',
            '-framerate',
            '30',
            '-i',
            `video=${device}`,
            '-t',
            '15',
            '-f',
            'null',
            '-',
          ],
          { stdio: 'ignore' },
        );
        await once(holder, 'spawn');
        await delay(1500);
        expect(holder.exitCode).toBeNull();

        const dshowTarget = `${rtsp}/pda_dshow_busy`;
        const busyAttempt = await runCapture('ffmpeg', buildDshowRtspArgs(device, dshowTarget));
        expect(busyAttempt.exitCode).not.toBe(0);
        expect((await tester.test(dshowTarget, 'TCP')).success).toBe(false);

        await stopPublisher(holder);
        holder = undefined;
        await delay(800);

        dshowPublisher = spawn('ffmpeg', buildDshowRtspArgs(device, dshowTarget, true), {
          stdio: 'ignore',
        });
        await once(dshowPublisher, 'spawn');
        await waitFor(
          async () => (await tester.test(dshowTarget, 'TCP')).success,
          'DirectShow webcam RTSP stream after device release',
          25_000,
        );
        const { stdout } = await run(
          'ffprobe',
          [
            '-v',
            'error',
            '-rtsp_transport',
            'tcp',
            '-select_streams',
            'v:0',
            '-show_entries',
            'stream=codec_name',
            '-of',
            'json',
            dshowTarget,
          ],
          { timeout: 12_000 },
        );
        expect(JSON.parse(stdout)).toMatchObject({
          streams: [{ codec_name: 'h264' }],
        });
      } finally {
        await Promise.all([stopPublisher(holder), stopPublisher(dshowPublisher)]);
      }
    },
  );

  winIt(
    'PDA-RTSP-003-02 fails cleanly when DirectShow webcam endpoint is disconnected',
    async () => {
      const { disconnected } = await listDshowVideoDevices();
      const disconnectedDevice = process.env.PDA_RTSP_DISCONNECTED_DEVICE ?? disconnected[0];
      if (!disconnectedDevice) {
        console.warn(
          'Skipping PDA-RTSP-003-02: no disconnected DirectShow (none) device or PDA_RTSP_DISCONNECTED_DEVICE set.',
        );
        return;
      }
      const result = await runCapture('ffmpeg', [
        '-nostdin',
        '-hide_banner',
        '-f',
        'dshow',
        '-i',
        `video=${disconnectedDevice}`,
        '-t',
        '2',
        '-f',
        'rtsp',
        `${rtsp}/pda_dshow_unplugged`,
      ]);
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toMatch(/Could not find (output pin|video device)|I\/O error/i);
      expect((await tester.test(`${rtsp}/pda_dshow_unplugged`, 'TCP')).success).toBe(false);
    },
  );
});
