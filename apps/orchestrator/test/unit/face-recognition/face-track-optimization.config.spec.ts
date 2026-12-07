import { ConfigService } from '@nestjs/config';
import { readFaceTrackOptimizationConfig } from '../../../src/face-recognition/face-track-optimization.config';

describe('Best-Shot production configuration', () => {
  it('waits for observation, requires paired frames and fails closed by default', () => {
    expect(readFaceTrackOptimizationConfig(new ConfigService({}))).toMatchObject({
      qualityGateTimeoutMs: 3500,
      bestShotWindowMs: 4000,
      bestShotMaxSamples: 32,
      minSampleIntervalMs: 150,
      bestShotEarlyDispatchEnabled: false,
      requireTimestampedFrame: true,
      qualityGateFailOpen: false,
      sessionCacheSimilarityThreshold: 0.52,
      sessionCacheMaxPrototypes: 5,
      sessionCachePrototypeDedupThreshold: 0.92,
      maxConcurrentAssessPerCamera: 1,
    });
  });

  it('reads FACE_QUALITY_GATE_TIMEOUT_MS override and falls back on invalid values', () => {
    expect(
      readFaceTrackOptimizationConfig(new ConfigService({ FACE_QUALITY_GATE_TIMEOUT_MS: '5000' }))
        .qualityGateTimeoutMs,
    ).toBe(5000);
    expect(
      readFaceTrackOptimizationConfig(new ConfigService({ FACE_QUALITY_GATE_TIMEOUT_MS: '0' }))
        .qualityGateTimeoutMs,
    ).toBe(3500);
    expect(
      readFaceTrackOptimizationConfig(new ConfigService({ FACE_QUALITY_GATE_TIMEOUT_MS: '-10' }))
        .qualityGateTimeoutMs,
    ).toBe(3500);
    expect(
      readFaceTrackOptimizationConfig(new ConfigService({ FACE_QUALITY_GATE_TIMEOUT_MS: 'abc' }))
        .qualityGateTimeoutMs,
    ).toBe(3500);
  });

  it('reads FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA override and falls back on invalid values', () => {
    expect(
      readFaceTrackOptimizationConfig(
        new ConfigService({ FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA: '4' }),
      ).maxConcurrentAssessPerCamera,
    ).toBe(4);
    expect(
      readFaceTrackOptimizationConfig(
        new ConfigService({ FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA: '0' }),
      ).maxConcurrentAssessPerCamera,
    ).toBe(1);
    expect(
      readFaceTrackOptimizationConfig(
        new ConfigService({ FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA: '-1' }),
      ).maxConcurrentAssessPerCamera,
    ).toBe(1);
    expect(
      readFaceTrackOptimizationConfig(
        new ConfigService({ FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA: 'abc' }),
      ).maxConcurrentAssessPerCamera,
    ).toBe(1);
  });

  it('handles omitted ConfigService, boolean variants, empty strings, and unit/non-negative fallbacks', () => {
    const defaults = readFaceTrackOptimizationConfig();
    expect(defaults.enabled).toBe(true);

    const cfg = readFaceTrackOptimizationConfig(
      new ConfigService({
        FACE_TRACK_OPTIMIZATION_ENABLED: true,
        FACE_QUALITY_GATE_ENABLED: '1',
        FACE_QUALITY_GATE_FAIL_OPEN: '0',
        FACE_BEST_SHOT_EARLY_DISPATCH_ENABLED: 'invalid-bool',
        FACE_REQUIRE_TIMESTAMPED_FRAME: '   ',
        FACE_QUALITY_GATE_TIMEOUT_MS: '',
        FACE_BEST_SHOT_WINDOW_MS: '',
        FACE_BEST_SHOT_MAX_SAMPLES: '',
        FACE_UNDETERMINED_MAX_RETRIES: '',
        FACE_BEST_SHOT_EARLY_DISPATCH_SCORE: '1.5',
        FACE_SESSION_CACHE_SIMILARITY_THRESHOLD: '',
        FACE_MIN_SAMPLE_INTERVAL_MS: '-5',
        FACE_UNDETERMINED_RETRY_COOLDOWN_MS: '0',
        FACE_UNKNOWN_RECHECK_MIN_QUALITY_GAIN: '0',
      }),
    );

    expect(cfg.enabled).toBe(true);
    expect(cfg.qualityGateEnabled).toBe(true);
    expect(cfg.qualityGateFailOpen).toBe(false);
    expect(cfg.bestShotEarlyDispatchEnabled).toBe(false);
    expect(cfg.requireTimestampedFrame).toBe(true);
    expect(cfg.qualityGateTimeoutMs).toBe(3500);
    expect(cfg.bestShotWindowMs).toBe(4000);
    expect(cfg.bestShotMaxSamples).toBe(32);
    expect(cfg.undeterminedMaxRetries).toBe(2);
    expect(cfg.bestShotEarlyDispatchScore).toBe(0.95);
    expect(cfg.sessionCacheSimilarityThreshold).toBe(0.52);
    expect(cfg.minSampleIntervalMs).toBe(150);
    expect(cfg.undeterminedRetryCooldownMs).toBe(0);
    expect(cfg.unknownRecheckMinQualityGain).toBe(0);
  });
});
