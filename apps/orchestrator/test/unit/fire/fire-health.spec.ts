import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { FireHealthService } from '../../../src/fire/fire-health.service';
import { FireTelemetry } from '../../../src/fire/fire-telemetry.service';
import { FireIncidentsRepository } from '../../../src/fire/fire-incidents.repository';
import { FireAiClient } from '../../../src/fire/fire-ai.client';
import type { FireAiHealthDto } from '../../../src/fire/fire-health.dto';
import { fireConfig, fireFrame } from '../../support/fixtures/fire-fixtures';
import { Test, type TestingModule } from '@nestjs/testing';
import { FireConfig } from '../../../src/fire/fire.config';
import { FireFramesConsumer } from '../../../src/fire/fire-frames.consumer';
import { FireProcessorService } from '../../../src/fire/fire-processor.service';

function readyAi(): FireAiHealthDto {
  return {
    status: 'READY',
    instanceId: randomUUID(),
    modelVersion: 'fire-smoke-yolo26n-checkpoint-nms-v2',
    modelLoaded: true,
    requestCount: 1,
    errorCount: 0,
    staleFrameCount: 0,
    capacityRejectedCount: 0,
    inFlight: 0,
    lastRequestAt: new Date().toISOString(),
    lastSuccessAt: new Date().toISOString(),
    lastErrorCode: null,
    lastDurationMs: 50,
  };
}

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

interface HealthFixture {
  module: TestingModule;
  ai: { health: jest.Mock<Promise<FireAiHealthDto>, []> };
  repository: { listEnabledCameras: jest.Mock<Promise<{ slug: string }[]>, []> };
  telemetry: FireTelemetry;
  health: FireHealthService;
}
async function fixture(enabled = true): Promise<HealthFixture> {
  const ai = { health: jest.fn().mockResolvedValue(readyAi()) };
  const repository = { listEnabledCameras: jest.fn().mockResolvedValue([{ slug: 'cam_fire' }]) };
  const module = await Test.createTestingModule({
    providers: [
      FireTelemetry,
      FireHealthService,
      { provide: FireConfig, useValue: fireConfig({ M3_ENABLED: String(enabled) }) },
      { provide: FireAiClient, useValue: ai },
      { provide: FireIncidentsRepository, useValue: repository },
    ],
  }).compile();
  return {
    module,
    ai,
    repository,
    telemetry: module.get(FireTelemetry),
    health: module.get(FireHealthService),
  };
}

it('requires observed fresh processing rather than MQTT traffic or generic liveness', async () => {
  jest.useFakeTimers();
  const { module, telemetry, health } = await fixture();
  try {
    telemetry.mqttConnected = true;
    expect((await health.check()).cameras[0].status).toBe('NO_FRAMES');
    telemetry.received(fireFrame(Date.now()));
    expect((await health.check()).status).toBe('DEGRADED');
    telemetry.processed('cam_fire');
    expect((await health.check()).status).toBe('READY');
    jest.advanceTimersByTime(5001);
    telemetry.received(fireFrame(Date.now()));
    expect((await health.check()).cameras[0].status).toBe('STALE');
    telemetry.failed('cam_fire', 'OBSERVATION_REJECTED');
    expect((await health.check()).cameras[0].status).toBe('ERROR');
    jest.advanceTimersByTime(1);
    telemetry.processed('cam_fire');
    const recovered = await health.check();
    expect(recovered.status).toBe('READY');
    expect(recovered.cameras[0].processingErrors).toBe(1);
    expect(recovered.counters.processingErrors).toBe(1);
  } finally {
    await module.close();
  }
});

it('reports dependency failures, model mismatch and incomplete camera coverage as degraded', async () => {
  const { module, ai, repository, telemetry, health } = await fixture();
  try {
    telemetry.received(fireFrame(Date.now()));
    telemetry.processed('cam_fire');
    telemetry.mqttConnected = true;
    ai.health.mockRejectedValueOnce(new Error('offline'));
    expect((await health.check()).ai).toBeNull();
    ai.health.mockResolvedValueOnce({ ...readyAi(), modelVersion: 'wrong-model' });
    expect((await health.check()).status).toBe('DEGRADED');
    repository.listEnabledCameras.mockRejectedValueOnce(new Error('database offline'));
    expect((await health.check()).databaseAvailable).toBe(false);
    repository.listEnabledCameras.mockResolvedValueOnce(
      Array.from({ length: 17 }, (_, i) => ({ slug: `cam_${i}` })),
    );
    const truncated = await health.check();
    expect(truncated.camerasTruncated).toBe(true);
    expect(truncated.cameras).toHaveLength(16);
    expect(truncated.status).toBe('DEGRADED');
    telemetry.mqttConnected = false;
    expect((await health.check()).status).toBe('DEGRADED');
  } finally {
    await module.close();
  }
});

it('disabled health does not connect to AI or the database', async () => {
  const { module, ai, repository, health } = await fixture(false);
  try {
    expect((await health.check()).status).toBe('DISABLED');
    expect(ai.health).not.toHaveBeenCalled();
    expect(repository.listEnabledCameras).not.toHaveBeenCalled();
  } finally {
    await module.close();
  }
});

it('rejects malformed AI diagnostics rather than reporting spoofed readiness', async () => {
  jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(JSON.stringify({ ...readyAi(), modelLoaded: 'true' })));
  const client = new FireAiClient(
    new ConfigService({ AI_INTERNAL_TOKEN: 'test-only' }),
    fireConfig(),
  );
  await expect(client.health()).rejects.toThrow('Invalid fire health fields');
});

it('counts queue and camera-capacity drops while processing remains bounded', async () => {
  let release = (): void => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const processor = { process: jest.fn().mockReturnValue(blocked) };
  const module = await Test.createTestingModule({
    providers: [
      FireFramesConsumer,
      FireTelemetry,
      { provide: ConfigService, useValue: new ConfigService() },
      { provide: FireConfig, useValue: fireConfig({ FIRE_MAX_CAMERAS: 1 }) },
      { provide: FireProcessorService, useValue: processor },
    ],
  }).compile();
  const consumer = module.get(FireFramesConsumer);
  try {
    for (let index = 0; index < 5; index++)
      consumer.accept(fireFrame(Date.now(), `frame-${index}`));
    consumer.accept(fireFrame(Date.now(), 'other', 'another-camera'));
    const telemetry = module.get(FireTelemetry);
    expect(processor.process).toHaveBeenCalledTimes(1);
    expect(telemetry.counters.queueDroppedFrames).toBe(2);
    expect(telemetry.counters.capacityDroppedFrames).toBe(1);
    expect(telemetry.camera('cam_fire').status).toBe('STARTING');
  } finally {
    consumer.onModuleDestroy();
    release();
    await module.close();
  }
});

it('processes the newest queued frame after busy inference instead of older superseded frames', async () => {
  let releaseFirst = (): void => {};
  const firstBlocked = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const processedIds: string[] = [];
  const processor = {
    process: jest.fn().mockImplementation(async (frame: ReturnType<typeof fireFrame>) => {
      processedIds.push(frame.header.frameId);
      if (processedIds.length === 1) {
        await firstBlocked;
      }
    }),
  };
  const module = await Test.createTestingModule({
    providers: [
      FireFramesConsumer,
      FireTelemetry,
      { provide: ConfigService, useValue: new ConfigService() },
      { provide: FireConfig, useValue: fireConfig() },
      { provide: FireProcessorService, useValue: processor },
    ],
  }).compile();
  const consumer = module.get(FireFramesConsumer);
  try {
    const base = Date.now();
    consumer.accept(fireFrame(base, 'frame-0'));
    consumer.accept(fireFrame(base + 200, 'frame-1'));
    consumer.accept(fireFrame(base + 400, 'frame-2'));
    releaseFirst();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(processedIds).toEqual(['frame-0', 'frame-2']);
    expect(module.get(FireTelemetry).counters.queueDroppedFrames).toBe(1);
  } finally {
    consumer.onModuleDestroy();
    releaseFirst();
    await module.close();
  }
});

it('covers FireHealthController, FireFramesConsumer MQTT callbacks, fire-frame codec/config edges and evidence validators', async () => {
  const { EventEmitter } = await import('node:events');
  const mqtt = (await import('mqtt')).default;
  const { FireHealthController } = await import('../../../src/fire/fire-health.controller');
  const { FireConfig: FireConfigCls } = await import('../../../src/fire/fire.config');
  const { decodeFireFrame } = await import('../../../src/fire/fire-frame.codec');
  const { validateFireObservation, validateFireConfirmation } =
    await import('../../../src/fire/fire-evidence.validator');
  const { fireResponse } = await import('../../support/fixtures/fire-fixtures');

  // 1. FireHealthController
  const mockHealth = { check: jest.fn().mockResolvedValue({ status: 'ok', active: true }) };
  const ctrl = new FireHealthController(mockHealth as never);
  await expect(ctrl.check()).resolves.toEqual({ status: 'ok', active: true });

  // 2. FireConfig edges
  const defaultCfg = new FireConfigCls(new ConfigService());
  expect(defaultCfg.threshold).toBe(0.5);
  expect(() => new FireConfigCls(new ConfigService({ FIRE_CONFIDENCE_THRESHOLD: '-5' }))).toThrow(
    'Invalid FIRE_CONFIDENCE_THRESHOLD',
  );
  expect(
    () =>
      new FireConfigCls(
        new ConfigService({
          FIRE_CONFIRMATION_WINDOW_SECONDS: '1',
          FIRE_MAX_FRAME_GAP_SECONDS: '2',
        }),
      ),
  ).toThrow('Invalid FIRE temporal window');
  expect(
    () =>
      new FireConfigCls(
        new ConfigService({ FIRE_FRAME_MAX_AGE_SECONDS: '5', FIRE_HEALTH_STALE_SECONDS: '1' }),
      ),
  ).toThrow('FIRE health freshness must not be shorter than the frame age budget');

  // 3. decodeFireFrame invalid edges
  expect(() => decodeFireFrame(Buffer.from([1, 2]), defaultCfg)).toThrow('Invalid fire frame size');
  const badHdrLen = Buffer.alloc(10);
  badHdrLen.writeUInt32BE(1, 0);
  expect(() => decodeFireFrame(badHdrLen, defaultCfg)).toThrow('Invalid fire frame header');
  const arrayHdr = Buffer.from('[]', 'utf8');
  const arrPayload = Buffer.concat([
    Buffer.from([0, 0, 0, 2]),
    arrayHdr,
    Buffer.from([0xff, 0xd8]),
  ]);
  expect(() => decodeFireFrame(arrPayload, defaultCfg)).toThrow('Invalid fire frame header');
  const badFieldsHdr = Buffer.from('{"unknown":1}', 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(badFieldsHdr.length, 0);
  expect(() =>
    decodeFireFrame(Buffer.concat([lenBuf, badFieldsHdr, Buffer.from([0xff, 0xd8])]), defaultCfg),
  ).toThrow('Invalid fire frame fields');
  const validHdr = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      cameraSlug: 'cam1',
      sourceSessionId: 's1',
      frameId: 'f1',
      frameTimestamp: new Date().toISOString(),
      frameWidth: 640,
      frameHeight: 480,
    }),
  );
  const vLen = Buffer.alloc(4);
  vLen.writeUInt32BE(validHdr.length, 0);
  expect(() =>
    decodeFireFrame(Buffer.concat([vLen, validHdr, Buffer.from([0x00, 0x01])]), defaultCfg),
  ).toThrow('Invalid JPEG payload');

  // 4. FireFramesConsumer.onModuleInit + MQTT event callbacks + error handling
  const fakeClient = Object.assign(new EventEmitter(), {
    subscribe: jest.fn((_topic: string, _opts: unknown, cb: (err?: Error) => void) =>
      cb(new Error('sub fail')),
    ),
    end: jest.fn(),
  });
  const connectSpy = jest.spyOn(mqtt, 'connect').mockReturnValue(fakeClient as never);
  const telemetry = new FireTelemetry(defaultCfg);
  const processor = { process: jest.fn().mockRejectedValue(new Error('proc fail')) };
  const consumer = new FireFramesConsumer(
    new ConfigService(),
    fireConfig({ FIRE_MAX_CAMERAS: 10 }),
    processor as never,
    telemetry,
  );
  consumer.onModuleInit();
  fakeClient.emit('connect');
  fakeClient.emit('close');
  fakeClient.emit('offline');
  fakeClient.emit('reconnect');
  fakeClient.emit('end');
  fakeClient.emit('error', new Error('mqtt err'));
  fakeClient.emit('message', 'other/topic', Buffer.from([1]));
  fakeClient.emit('message', fireConfig().topic, Buffer.from([1, 2])); // invalidFrames++
  const staleHdr = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      cameraSlug: 'cam1',
      sourceSessionId: 's1',
      frameId: 'f-old',
      frameTimestamp: new Date(Date.now() - 60_000).toISOString(),
      frameWidth: 640,
      frameHeight: 480,
    }),
  );
  const sLen = Buffer.alloc(4);
  sLen.writeUInt32BE(staleHdr.length, 0);
  fakeClient.emit(
    'message',
    fireConfig().topic,
    Buffer.concat([sLen, staleHdr, Buffer.from([0xff, 0xd8])]),
  ); // staleFrames++
  consumer.accept(fireFrame(Date.now(), 'f-err'));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(telemetry.counters.invalidFrames).toBeGreaterThanOrEqual(1);
  expect(telemetry.counters.staleFrames).toBeGreaterThanOrEqual(1);
  expect(telemetry.counters.processingErrors).toBeGreaterThanOrEqual(1);
  consumer.onModuleDestroy();
  connectSpy.mockRestore();

  // 5. Evidence validators error branches
  const fFrame = fireFrame(Date.now(), 'obs-1');
  const fResp = fireResponse(fFrame);
  expect(() =>
    validateFireObservation(fFrame, { ...fResp, processedAt: 'invalid-date' }, defaultCfg),
  ).toThrow('Invalid fire processing timestamp');
  expect(() =>
    validateFireObservation(
      fFrame,
      {
        ...fResp,
        maxConfidence: 0.9,
        detections: [
          {
            label: 'fire',
            confidence: 0.9,
            boundingBox: { x: 0.8, y: 0.8, width: 0.5, height: 0.5 },
          },
        ],
      },
      defaultCfg,
    ),
  ).toThrow('Fire bounding box exceeds full frame');
  const baseMs = Date.now();
  const obs = [
    { id: 'f1', at: baseMs, score: 0.8 },
    { id: 'f2', at: baseMs + 200, score: 0.85 },
    { id: 'f3', at: baseMs + 400, score: 0.9 },
  ];
  const confBase = {
    ...fResp,
    frameId: 'f3',
    observedAt: new Date(baseMs + 400).toISOString(),
    confirmed: true,
    reason: 'CONFIRMED',
    consecutiveFrames: 3,
    episodeId: '00000000-0000-5000-8000-000000000000',
    firstQualifiedAt: new Date(baseMs).toISOString(),
    confirmedAt: new Date(baseMs + 400).toISOString(),
    qualifyingFrameIds: ['f1', 'f2', 'f3'],
    qualifyingFrameTimestamps: obs.map((o) => new Date(o.at).toISOString()),
    incidentConfidence: 0.8,
  } as never;
  expect(() => validateFireConfirmation(confBase, obs, defaultCfg)).toThrow(
    'Invalid fire episode identity',
  );
});
