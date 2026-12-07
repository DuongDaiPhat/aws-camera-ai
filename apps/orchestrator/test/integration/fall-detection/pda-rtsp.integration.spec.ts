import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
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
const slug = 'pda_rtsp';
const controlSlug = 'pda_rtsp_control';

async function waitFor(check: () => Promise<boolean>, label: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(500);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

suite('PDA FFmpeg → MediaMTX → Frigate integration', () => {
  jest.setTimeout(150_000);
  let network: StartedNetwork | undefined;
  let media: StartedTestContainer | undefined;
  let frigate: StartedTestContainer | undefined;
  let publisher: ChildProcess | undefined;
  let controlPublisher: ChildProcess | undefined;
  let rtsp: string;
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

  async function stopPublisher(process?: ChildProcess) {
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
    await waitFor(
      async () => (await tester.test(`${rtsp}/${slug}`, 'TCP')).success,
      'FFmpeg publisher',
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
      cameras: { [slug]: camera(slug), [controlSlug]: camera(controlSlug) },
      logger: { default: 'warning' },
    });
    frigate = await new GenericContainer('ghcr.io/blakeblackshear/frigate:0.18.0')
      .withNetwork(network)
      .withExposedPorts(5000)
      .withCopyContentToContainer([{ content: config, target: '/config/config.yml' }])
      .withWaitStrategy(Wait.forHttp('/api/stats', 5000))
      .withStartupTimeout(100_000)
      .start();
    detector = new FrigateClientService(
      new ConfigService({
        FRIGATE_URL: `http://${frigate.getHost()}:${frigate.getMappedPort(5000)}`,
      }),
    );
  });

  afterAll(async () => {
    try {
      await Promise.all([stopPublisher(publisher), stopPublisher(controlPublisher)]);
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
});
