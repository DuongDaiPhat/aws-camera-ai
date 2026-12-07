import { ConfigService } from '@nestjs/config';
import sharp from 'sharp';
import { FrigateMediaAdapter } from '../../../src/media/frigate-media.adapter';

function packPoseEnvelope(header: Record<string, unknown>, imageBytes: Buffer): Buffer {
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const buf = Buffer.alloc(4 + headerBuf.length + imageBytes.length);
  buf.writeUInt32BE(headerBuf.length, 0);
  headerBuf.copy(buf, 4);
  imageBytes.copy(buf, 4 + headerBuf.length);
  return buf;
}

describe('FrigateMediaAdapter', () => {
  let adapter: FrigateMediaAdapter;
  let jpeg320x480: Buffer;
  let png320x480: Buffer;
  let png120x120: Buffer;
  let png200x420: Buffer;
  const originalFetch = global.fetch;

  beforeAll(async () => {
    jpeg320x480 = await sharp({
      create: { width: 320, height: 480, channels: 3, background: { r: 20, g: 80, b: 140 } },
    })
      .jpeg()
      .toBuffer();
    png320x480 = await sharp({
      create: { width: 320, height: 480, channels: 3, background: { r: 20, g: 80, b: 140 } },
    })
      .png()
      .toBuffer();
    png120x120 = await sharp({
      create: { width: 120, height: 120, channels: 3, background: { r: 40, g: 90, b: 120 } },
    })
      .png()
      .toBuffer();
    png200x420 = await sharp({
      create: { width: 200, height: 420, channels: 3, background: { r: 50, g: 60, b: 70 } },
    })
      .png()
      .toBuffer();
  });

  beforeEach(() => {
    const configService = {
      get: jest.fn((_key: string, defaultVal: string) => defaultVal),
    } as unknown as ConfigService;
    adapter = new FrigateMediaAdapter(configService);
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function validHeader(cameraSlug = 'cam_livingroom', tsSec = 1700000000, trackId = 'trk-1') {
    return {
      schemaVersion: 1,
      sourceSessionId: 'sess-1',
      frameId: `f-${tsSec}`,
      cameraSlug,
      frameTimestamp: tsSec,
      frameWidth: 320,
      frameHeight: 480,
      persons: [
        {
          trackId,
          boundingBox: { x: 0.1, y: 0.1, width: 0.5, height: 0.6 },
          observedAt: tsSec,
        },
      ],
    };
  }

  it('accepts timestamped frames, enforces freshness/order/24-camera cap, and extracts person context & crops', async () => {
    const now = 1700000000_500;
    expect(adapter.acceptTimestampedFrame(Buffer.from([1]), now)).toBeUndefined();
    expect(
      adapter.acceptTimestampedFrame(
        packPoseEnvelope(validHeader('bad-slug', 1700000000), jpeg320x480),
        now,
      ),
    ).toBeUndefined();
    expect(
      adapter.acceptTimestampedFrame(
        packPoseEnvelope(validHeader('cam_livingroom', 1700000000 - 5), jpeg320x480),
        now,
      ),
    ).toBeUndefined();

    const accepted = adapter.acceptTimestampedFrame(
      packPoseEnvelope(validHeader('cam_livingroom', 1700000000), jpeg320x480),
      now,
    );
    expect(accepted?.header.cameraSlug).toBe('cam_livingroom');

    // Out-of-order frame is ignored
    expect(
      adapter.acceptTimestampedFrame(
        packPoseEnvelope(validHeader('cam_livingroom', 1699999999.5), jpeg320x480),
        now,
      ),
    ).toBeUndefined();

    expect(adapter.getTimestampedFrameTime('cam_livingroom')).toBe(1700000000_000);
    expect(adapter.getTimestampedFrameTime('cam_unknown')).toBeNull();

    const full = adapter.getTimestampedFullFrame('cam_livingroom', now + 200);
    expect(full?.frameWidth).toBe(320);
    expect(adapter.getTimestampedFullFrame('cam_unknown', now + 200)).toBeNull();

    const ctx = adapter.getTimestampedPersonContext('cam_livingroom', 'trk-1');
    expect(ctx?.trackId).toBe('trk-1');
    expect(ctx?.cropRegion.width).toBeGreaterThan(0);
    expect(adapter.getTimestampedPersonContext('cam_livingroom', 'missing')).toBeNull();

    const crop = await adapter.getTimestampedPersonCrop('cam_livingroom', 'trk-1', now + 100);
    expect(crop).not.toBeNull();

    // afterCapturedAt filter & missing person return null
    expect(
      await adapter.getTimestampedPersonCrop('cam_livingroom', 'trk-1', now + 100, 1700000000_000),
    ).toBeNull();
    expect(
      await adapter.getTimestampedPersonCrop('cam_livingroom', 'missing', now + 100),
    ).toBeNull();

    // Corrupt JPEG magic bytes hit catch block and return null
    adapter.acceptTimestampedFrame(
      packPoseEnvelope(
        validHeader('cam_corrupt', 1700000001),
        Buffer.from([0xff, 0xd8, 0x00, 0x00]),
      ),
      now + 1000,
    );
    expect(await adapter.getTimestampedPersonCrop('cam_corrupt', 'trk-1', now + 1000)).toBeNull();

    // Retaining >24 cameras evicts oldest; stale prune removes old frames
    for (let i = 0; i < 26; i++) {
      adapter.acceptTimestampedFrame(
        packPoseEnvelope(validHeader(`cam_cap_${i}`, 1700000001), jpeg320x480),
        now + 1000,
      );
    }
    expect(adapter.getTimestampedFrameTime('cam_cap_0')).toBeNull();
    expect(adapter.getTimestampedFullFrame('cam_cap_25', now + 10_000)).toBeNull();
  });

  it('extracts recognition head across aspect ratios and falls back on small or corrupt buffers', async () => {
    const small = await adapter.getRecognitionHead(png120x120);
    expect(small.heightFraction).toBe(1);
    expect(small.imageBuffer).toEqual(png120x120);

    const mediumAspect = await adapter.getRecognitionHead(png320x480); // 480/320 = 1.5 -> 0.4
    expect(mediumAspect.heightFraction).toBeLessThan(0.5);

    const tallAspect = await adapter.getRecognitionHead(png200x420); // 420/200 = 2.1 -> 0.35
    expect(tallAspect.heightFraction).toBeLessThan(0.45);

    const widerHead = await sharp({
      create: { width: 400, height: 300, channels: 3, background: { r: 10, g: 20, b: 30 } },
    })
      .png()
      .toBuffer(); // 300/400 = 0.75 -> 0.5 -> max(160, 150) = 160
    const wideRes = await adapter.getRecognitionHead(widerHead);
    expect(wideRes.heightFraction).toBeCloseTo(160 / 300, 3);

    const corrupt = Buffer.from('invalid-png');
    const fallback = await adapter.getRecognitionHead(corrupt);
    expect(fallback).toEqual({ imageBuffer: corrupt, heightFraction: 1 });
  });

  it('fetches current person crop and cropped snapshot, validating inputs and HTTP responses', async () => {
    const nowSec = Date.now() / 1000;
    expect(
      await adapter.getCurrentPersonCrop('bad-slug', [0, 0, 1, 1], 100, 100, nowSec),
    ).toBeNull();
    expect(await adapter.getCurrentPersonCrop('cam_ok', [0, 0, 1], 100, 100, nowSec)).toBeNull();
    expect(
      await adapter.getCurrentPersonCrop('cam_ok', [0.5, 0, 0.2, 1], 100, 100, nowSec),
    ).toBeNull();
    expect(await adapter.getCurrentPersonCrop('cam_ok', [0, 0, 1, 1], 0, 100, nowSec)).toBeNull();
    expect(
      await adapter.getCurrentPersonCrop('cam_ok', [0, 0, 1, 1], 5000, 5000, nowSec),
    ).toBeNull();
    expect(
      await adapter.getCurrentPersonCrop('cam_ok', [0, 0, 1, 1], 320, 480, nowSec - 10),
    ).toBeNull();

    // Non-ok or X-Frigate-Offline -> null
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, headers: new Headers() } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        headers: new Headers({ 'X-Frigate-Offline': 'true' }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        headers: new Headers(),
        arrayBuffer: jest.fn().mockResolvedValue(new ArrayBuffer(11 * 1024 * 1024)),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        headers: new Headers(),
        arrayBuffer: jest
          .fn()
          .mockResolvedValue(
            png320x480.buffer.slice(
              png320x480.byteOffset,
              png320x480.byteOffset + png320x480.byteLength,
            ),
          ),
      } as unknown as Response)
      .mockRejectedValueOnce(new Error('timeout'));

    expect(
      await adapter.getCurrentPersonCrop('cam_ok', [10, 10, 200, 300], 320, 480, nowSec),
    ).toBeNull();
    expect(
      await adapter.getCurrentPersonCrop('cam_ok', [10, 10, 200, 300], 320, 480, nowSec),
    ).toBeNull();
    expect(
      await adapter.getCurrentPersonCrop('cam_ok', [10, 10, 200, 300], 320, 480, nowSec),
    ).toBeNull();
    const cropped = await adapter.getCurrentPersonCrop(
      'cam_ok',
      [10, 10, 200, 300],
      320,
      480,
      nowSec,
    );
    expect(cropped).not.toBeNull();
    expect(
      await adapter.getCurrentPersonCrop('cam_ok', [10, 10, 200, 300], 320, 480, nowSec),
    ).toBeNull();

    // getCroppedSnapshot success, 404, and network error
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        arrayBuffer: jest.fn().mockResolvedValue(Uint8Array.from([1, 2, 3]).buffer),
      } as unknown as Response)
      .mockResolvedValueOnce({ ok: false, status: 404 } as unknown as Response)
      .mockRejectedValueOnce(new Error('network down'));

    expect(await adapter.getCroppedSnapshot('trk-1')).toEqual(Buffer.from([1, 2, 3]));
    expect(await adapter.getCroppedSnapshot('trk-missing')).toBeNull();
    expect(await adapter.getCroppedSnapshot('trk-err')).toBeNull();
  });
});
