import { Test } from '@nestjs/testing';
import { FireAiClient } from '../../../src/fire/fire-ai.client';
import { FireProcessorService } from '../../../src/fire/fire-processor.service';
import { FireTelemetry } from '../../../src/fire/fire-telemetry.service';
import { FireIncidentsRepository } from '../../../src/fire/fire-incidents.repository';
import { FireConfig } from '../../../src/fire/fire.config';
import { decodeFireFrame } from '../../../src/fire/fire-frame.codec';
import {
  validateFireConfirmation,
  validateFireObservation,
} from '../../../src/fire/fire-evidence.validator';
import { MediaService } from '../../../src/media/media.service';
import { EventsService } from '../../../src/events/events.service';
import {
  confirmedFire,
  fireConfig,
  fireFrame,
  fireResponse,
} from '../../support/fixtures/fire-fixtures';

describe('US-18 fire evidence and ingestion', () => {
  it('rejects smoke and the former mixed-class policy at the inference boundary', () => {
    const frame = fireFrame(Date.now());
    const result = fireResponse(frame);
    const smoke: unknown = { ...result.detections[0], label: 'smoke' };
    const legacy = Object.assign({}, result, { detections: [smoke] });
    expect(() => validateFireObservation(frame, legacy, fireConfig())).toThrow('Fire-only');
    expect(() =>
      validateFireObservation(
        frame,
        Object.assign({}, result, {
          confidencePolicyVersion: 'fire-temporal-min-v1',
        }),
        fireConfig(),
      ),
    ).toThrow('Fire-only');
  });
  it('validates each qualifying frame instead of trusting confirmed=true', () => {
    const at = Date.now();
    const confirmed = confirmedFire(at);
    const frames = [fireFrame(at - 1000), fireFrame(at - 500), fireFrame(at)];
    const observations = frames.map((item) => ({
      id: item.header.frameId,
      at: Date.parse(item.header.frameTimestamp),
      score: 0.9,
    }));
    expect(() => validateFireConfirmation(confirmed, observations, fireConfig())).not.toThrow();
    expect(() => validateFireConfirmation(confirmed, observations.slice(1), fireConfig())).toThrow(
      'Unobserved',
    );
    expect(() =>
      validateFireConfirmation({ ...confirmed, incidentConfidence: 1 }, observations, fireConfig()),
    ).toThrow('score');
    expect(() =>
      validateFireConfirmation(
        { ...confirmed, qualifyingFrameIds: ['same', 'same', 'same'] },
        observations,
        fireConfig(),
      ),
    ).toThrow('count');
    expect(() =>
      validateFireObservation(frames[2], { ...confirmed, cameraSlug: 'different' }, fireConfig()),
    ).toThrow('identity');
  });

  it('admits full-camera envelopes without person objects and rejects stale/oversize input', () => {
    const frame = fireFrame(Date.now());
    const header = Buffer.from(JSON.stringify(frame.header));
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(header.length);
    const payload = Buffer.concat([prefix, header, frame.image]);
    expect(decodeFireFrame(payload, fireConfig()).header.cameraSlug).toBe('cam_fire');
    expect(() => decodeFireFrame(payload, fireConfig(), Date.now() + 2000)).toThrow('Stale');
    expect(() => decodeFireFrame(Buffer.from([0, 0, 255, 255]), fireConfig())).toThrow();
    expect(() => decodeFireFrame(payload, fireConfig({ FIRE_MAX_IMAGE_PIXELS: 100 }))).toThrow(
      'pixels',
    );
  });

  it('persists only on frame three and does not let duplicates count twice', async () => {
    const repository = {
      findEnabledCamera: jest.fn().mockResolvedValue('camera-id'),
      confirm: jest.fn().mockResolvedValue({
        id: 'incident',
        eventId: 'event',
        cameraId: 'camera-id',
        created: true,
      }),
      clearActive: jest.fn(),
    };
    const media = { storeCameraSnapshot: jest.fn().mockResolvedValue(null) };
    const ai = { detect: jest.fn() };
    const module = await Test.createTestingModule({
      providers: [
        FireProcessorService,
        FireTelemetry,
        { provide: FireConfig, useValue: fireConfig() },
        { provide: FireAiClient, useValue: ai },
        { provide: FireIncidentsRepository, useValue: repository },
        { provide: MediaService, useValue: media },
        { provide: EventsService, useValue: { publishCommittedUpdate: jest.fn() } },
      ],
    }).compile();
    const service = module.get(FireProcessorService);
    const at = Date.now() - 600;
    const frames = [fireFrame(at), fireFrame(at + 200), fireFrame(at + 400)];
    ai.detect.mockResolvedValueOnce(fireResponse(frames[0]));
    await service.process(frames[0]);
    await service.process(frames[0]);
    expect(ai.detect).toHaveBeenCalledTimes(1);
    ai.detect.mockResolvedValueOnce(fireResponse(frames[1], frames.slice(0, 2)));
    await service.process(frames[1]);
    expect(repository.confirm).not.toHaveBeenCalled();
    ai.detect.mockResolvedValueOnce(fireResponse(frames[2], frames));
    await service.process(frames[2]);
    expect(repository.confirm).toHaveBeenCalledTimes(1);
    expect(module.get(FireTelemetry).counters.confirmedEpisodes).toBe(1);
    const payload = repository.confirm.mock.calls[0][2];
    expect(payload.module).toBe('M3_FIRE');
    expect(payload.results[0].label).toBe('FIRE_SMOKE_DETECTED');
    expect(media.storeCameraSnapshot).toHaveBeenCalledWith(
      'event',
      new Date(frames[2].header.frameTimestamp),
      frames[2].image,
      1280,
      720,
    );
    await module.close();
  });

  it('disabled camera and unobserved model confirmation cannot create an incident', async () => {
    const repository = {
      findEnabledCamera: jest.fn().mockResolvedValue(null),
      confirm: jest.fn(),
      clearActive: jest.fn(),
    };
    const ai = { detect: jest.fn().mockResolvedValue(confirmedFire()) };
    const module = await Test.createTestingModule({
      providers: [
        FireProcessorService,
        FireTelemetry,
        { provide: FireConfig, useValue: fireConfig() },
        { provide: FireAiClient, useValue: ai },
        { provide: FireIncidentsRepository, useValue: repository },
        { provide: MediaService, useValue: { storeCameraSnapshot: jest.fn() } },
        { provide: EventsService, useValue: { publishCommittedUpdate: jest.fn() } },
      ],
    }).compile();
    const service = module.get(FireProcessorService);
    await service.process(fireFrame(Date.now()));
    expect(ai.detect).not.toHaveBeenCalled();
    repository.findEnabledCamera.mockResolvedValue('camera-id');
    const response = confirmedFire();
    ai.detect.mockResolvedValue(response);
    await service.process(fireFrame(Date.parse(response.observedAt)));
    expect(repository.confirm).not.toHaveBeenCalled();
    await module.close();
  });

  it('accepts fresh frames whose CPU inference finishes within maxAge + timeout and rejects hung responses', async () => {
    jest.useFakeTimers();
    const baseTime = Date.parse('2026-11-30T03:00:00.000Z');
    jest.setSystemTime(baseTime);
    const repository = {
      findEnabledCamera: jest.fn().mockResolvedValue('camera-id'),
      confirm: jest.fn().mockResolvedValue({
        id: 'incident-budget',
        eventId: 'event-budget',
        cameraId: 'camera-id',
        created: true,
      }),
      clearActive: jest.fn(),
    };
    const ai = { detect: jest.fn() };
    const module = await Test.createTestingModule({
      providers: [
        FireProcessorService,
        FireTelemetry,
        {
          provide: FireConfig,
          useValue: fireConfig({
            FIRE_FRAME_MAX_AGE_SECONDS: '1',
            FIRE_REQUEST_TIMEOUT_MS: '2000',
          }),
        },
        { provide: FireAiClient, useValue: ai },
        { provide: FireIncidentsRepository, useValue: repository },
        {
          provide: MediaService,
          useValue: { storeCameraSnapshot: jest.fn().mockResolvedValue(null) },
        },
        { provide: EventsService, useValue: { publishCommittedUpdate: jest.fn() } },
      ],
    }).compile();

    try {
      const service = module.get(FireProcessorService);
      const telemetry = module.get(FireTelemetry);
      // Each frame arrives 600ms after capture (fresh <= 1000ms), then inference takes 600ms
      // (total age 1200ms > 1000ms admission age, but well within 1000 + 2000 = 3000ms budget).
      const frames = [
        fireFrame(baseTime - 600),
        fireFrame(baseTime - 100),
        fireFrame(baseTime + 400),
      ];
      for (const [index, frame] of frames.entries()) {
        jest.setSystemTime(Date.parse(frame.header.frameTimestamp) + 600);
        ai.detect.mockImplementationOnce(async () => {
          jest.advanceTimersByTime(600);
          return fireResponse(frame, frames.slice(0, index + 1));
        });
        await service.process(frame);
      }
      expect(repository.confirm).toHaveBeenCalledTimes(1);
      expect(telemetry.counters.staleFrames).toBe(0);

      // A hung response exceeding maxAge (1s) + timeout (2s) must still be rejected as stale.
      const hungFrame = fireFrame(baseTime + 900);
      jest.setSystemTime(baseTime + 1400);
      ai.detect.mockImplementationOnce(async () => {
        jest.advanceTimersByTime(2600);
        return fireResponse(hungFrame, [hungFrame]);
      });
      await service.process(hungFrame);
      expect(telemetry.counters.staleFrames).toBe(1);
    } finally {
      await module.close();
      jest.useRealTimers();
    }
  });

  it('covers stale rejection, gap reset, ACTIVE_EPISODE mismatch, observeClear clearActive, and pending cancellation', async () => {
    jest.useFakeTimers();
    const baseTime = Date.parse('2026-11-30T04:00:00.000Z');
    jest.setSystemTime(baseTime);
    const repository = {
      findEnabledCamera: jest.fn().mockResolvedValue('camera-id'),
      confirm: jest.fn().mockResolvedValue({
        id: 'incident-1',
        eventId: 'event-1',
        cameraId: 'camera-id',
        created: true,
      }),
      clearActive: jest.fn().mockResolvedValue(undefined),
    };
    const ai = { detect: jest.fn() };
    const delivery = {
      dispatch: jest.fn().mockRejectedValue(new Error('immediate delivery boom')),
    };
    const module = await Test.createTestingModule({
      providers: [
        FireProcessorService,
        FireTelemetry,
        {
          provide: FireConfig,
          useValue: fireConfig({ FIRE_CLEAR_SECONDS: '5', FIRE_MAX_FRAME_GAP_SECONDS: '1' }),
        },
        { provide: FireAiClient, useValue: ai },
        { provide: FireIncidentsRepository, useValue: repository },
        {
          provide: MediaService,
          useValue: { storeCameraSnapshot: jest.fn().mockResolvedValue({ id: 'snap' }) },
        },
        { provide: EventsService, useValue: { publishCommittedUpdate: jest.fn() } },
        {
          provide: (await import('../../../src/fire/fire-delivery.service')).FireDeliveryService,
          useValue: delivery,
        },
      ],
    }).compile();

    try {
      const service = module.get(FireProcessorService);
      const telemetry = module.get(FireTelemetry);

      // 1. Stale admission
      await service.process(fireFrame(baseTime - 5000));
      expect(telemetry.counters.staleFrames).toBe(1);

      // 2. AI returns STALE_FRAME -> recordObservation & restartEvidence (regenerates aiSession)
      const f1 = fireFrame(baseTime);
      ai.detect.mockImplementationOnce(async (ef) => ({
        ...fireResponse(ef),
        reason: 'STALE_FRAME',
      }));
      await service.process(f1);
      expect(telemetry.counters.staleFrames).toBe(2);

      // 3. ACTIVE_EPISODE without confirmation -> restartEvidence; then NEGATIVE clear for >=5s -> clearActive
      const f2 = fireFrame(baseTime + 200);
      ai.detect.mockImplementationOnce(async (ef) => ({
        ...fireResponse(ef),
        reason: 'ACTIVE_EPISODE',
        detections: [
          {
            label: 'fire',
            confidence: 0.9,
            boundingBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
          },
        ],
        maxConfidence: 0.9,
      }));
      await service.process(f2);

      const negStart = fireFrame(baseTime + 400);
      ai.detect.mockImplementationOnce(async (ef) => ({
        ...fireResponse(ef),
        reason: 'NEGATIVE',
        detections: [],
        maxConfidence: null,
      }));
      await service.process(negStart);

      // Gap > 1s resets evidence first, then continuous NEGATIVE frames across 5s trigger clearActive
      const gapNeg = fireFrame(baseTime + 2000);
      jest.setSystemTime(baseTime + 2000);
      ai.detect.mockImplementationOnce(async (ef) => ({
        ...fireResponse(ef),
        reason: 'NEGATIVE',
        detections: [],
        maxConfidence: null,
      }));
      await service.process(gapNeg);

      for (const offset of [2800, 3600, 4400, 5200, 6000, 6800, 7200]) {
        const negFrame = fireFrame(baseTime + offset);
        jest.setSystemTime(baseTime + offset);
        ai.detect.mockImplementationOnce(async (ef) => ({
          ...fireResponse(ef),
          reason: 'NEGATIVE',
          detections: [],
          maxConfidence: null,
        }));
        await service.process(negFrame);
      }
      expect(repository.clearActive).toHaveBeenCalledTimes(1);

      // Non-negative low-confidence reason resets negativeSince
      const nonNegLow = fireFrame(baseTime + 7500);
      jest.setSystemTime(baseTime + 7500);
      ai.detect.mockImplementationOnce(async (ef) => ({
        ...fireResponse(ef),
        reason: 'MONITORING',
        detections: [],
        maxConfidence: 0.2,
      }));
      await service.process(nonNegLow);

      // 4. Confirm persistence error -> onModuleInit interval clears pending when camera turns off
      const c1 = fireFrame(baseTime + 7800);
      const c2 = fireFrame(baseTime + 8000);
      const c3 = fireFrame(baseTime + 8200);
      const frames = [c1, c2, c3];
      for (const [i, fr] of frames.entries()) {
        jest.setSystemTime(Date.parse(fr.header.frameTimestamp));
        ai.detect.mockImplementationOnce(async (ef) => fireResponse(ef, frames.slice(0, i + 1)));
        await service.process(fr);
      }
      // Delivery dispatch rejection is logged without throwing
      expect(delivery.dispatch).toHaveBeenCalledTimes(1);

      // Retry pending when camera becomes disabled -> cancels pending cleanly
      repository.confirm.mockRejectedValueOnce(new Error('tmp db fail'));
      const d1 = fireFrame(baseTime + 8400, 'c4-f1');
      const d2 = fireFrame(baseTime + 8600, 'c4-f2');
      const d3 = fireFrame(baseTime + 8800, 'c4-f3');
      for (const [i, fr] of [d1, d2, d3].entries()) {
        jest.setSystemTime(Date.parse(fr.header.frameTimestamp));
        ai.detect.mockImplementationOnce(async (ef) =>
          fireResponse(ef, [d1, d2, d3].slice(0, i + 1)),
        );
        await service.process(fr);
      }
      service.onModuleInit();
      repository.findEnabledCamera.mockResolvedValueOnce(null);
      jest.setSystemTime(baseTime + 17000);
      await jest.advanceTimersByTimeAsync(2000);
      service.onModuleDestroy();
    } finally {
      await module.close();
      jest.useRealTimers();
    }
  });
});
