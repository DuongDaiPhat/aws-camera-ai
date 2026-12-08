/**
 * Shared k6 Thresholds & Load Stage Presets (Gate 5 — Performance Test).
 *
 * Baseline SLO from LO_TRINH_KIEM_THU_4_NGAY_5_THANH_VIEN.md:
 * - REST read endpoints: `http_req_failed < 0.01` (< 1%), `p(95) < 500ms`
 * - Staging runs MUST be executed sequentially in 15-minute slots during 07:05-00:50 VN.
 * - Heavy Stress / Argon2id burst / Edge AI saturation runs on Local / isolated Edge.
 */

export const REST_READ_THRESHOLDS = {
  http_req_failed: ['rate<0.01'],
  http_req_duration: ['p(95)<500'],
  checks: ['rate>0.99'],
};

export function buildRestReadThresholds(overrides = {}) {
  const p95Ms = Number(__ENV.P95_THRESHOLD_MS || 500);
  const maxErrorRate = Number(__ENV.MAX_ERROR_RATE || 0.01);
  return Object.assign(
    {
      http_req_failed: [`rate<${maxErrorRate}`],
      http_req_duration: [`p(95)<${p95Ms}`],
      checks: ['rate>0.99'],
    },
    overrides,
  );
}

export function buildSoakThresholds(overrides = {}) {
  const p95Ms = Number(__ENV.P95_THRESHOLD_MS || 500);
  const p99Ms = Number(__ENV.P99_THRESHOLD_MS || 1200);
  return Object.assign(
    {
      http_req_failed: ['rate<0.01'],
      http_req_duration: [`p(95)<${p95Ms}`, `p(99)<${p99Ms}`],
      checks: ['rate>0.99'],
    },
    overrides,
  );
}

export function buildEdgeAiThresholds({ p95Ms = 2000, allowContention503 = false } = {}) {
  const effectiveP95 = Number(__ENV.P95_THRESHOLD_MS || p95Ms);
  if (allowContention503) {
    // When intentionally saturating Edge AI 2 vCPU to prove HTTP 503 backpressure,
    // track latency and non-503 unexpected failures via custom metrics.
    return {
      http_req_duration: [`p(95)<${effectiveP95}`],
    };
  }
  return {
    http_req_failed: ['rate<0.01'],
    http_req_duration: [`p(95)<${effectiveP95}`],
    checks: ['rate>0.99'],
  };
}

export function buildLoadStages(mode = (__ENV.K6_MODE || 'staging').toLowerCase(), overrides = {}) {
  const presets = {
    smoke: {
      rampUp: __ENV.RAMP_UP || '5s',
      hold: __ENV.HOLD_DURATION || '15s',
      rampDown: __ENV.RAMP_DOWN || '5s',
      targetVUs: Number(__ENV.TARGET_VUS || 2),
    },
    demo: {
      rampUp: __ENV.RAMP_UP || '10s',
      hold: __ENV.HOLD_DURATION || '30s',
      rampDown: __ENV.RAMP_DOWN || '5s',
      targetVUs: Number(__ENV.TARGET_VUS || 10),
    },
    staging: {
      rampUp: __ENV.RAMP_UP || '30s',
      hold: __ENV.HOLD_DURATION || '120s',
      rampDown: __ENV.RAMP_DOWN || '15s',
      targetVUs: Number(__ENV.TARGET_VUS || 20),
    },
    soak: {
      rampUp: __ENV.RAMP_UP || '60s',
      hold: __ENV.HOLD_DURATION || '15m',
      rampDown: __ENV.RAMP_DOWN || '30s',
      targetVUs: Number(__ENV.TARGET_VUS || 12),
    },
    stress: {
      // For Local / isolated Edge only — do NOT run heavy stress on shared Staging EC2 t3.small!
      stages: [
        { duration: '20s', target: 10 },
        { duration: '30s', target: 25 },
        { duration: '30s', target: 50 },
        { duration: '15s', target: 0 },
      ],
    },
  };

  const selected = Object.assign({}, presets[mode] || presets.staging, overrides);
  if (Array.isArray(selected.stages)) {
    return selected.stages;
  }

  return [
    { duration: selected.rampUp, target: selected.targetVUs },
    { duration: selected.hold, target: selected.targetVUs },
    { duration: selected.rampDown, target: 0 },
  ];
}

export function buildWarmupAndMeasuredScenarios({
  mode = (__ENV.K6_MODE || 'staging').toLowerCase(),
  warmupDuration = mode === 'smoke' ? '5s' : '15s',
  warmupVUs = mode === 'smoke' ? 1 : 3,
  stages = buildLoadStages(mode),
  warmupExec = 'runWarmup',
  measuredExec = 'runMeasured',
} = {}) {
  return {
    warmup: {
      executor: 'constant-vus',
      exec: warmupExec,
      vus: warmupVUs,
      duration: warmupDuration,
      startTime: '0s',
      tags: { phase: 'warmup' },
    },
    measured: {
      executor: 'ramping-vus',
      exec: measuredExec,
      startVUs: 0,
      startTime: warmupDuration,
      stages,
      gracefulRampDown: '10s',
      tags: { phase: 'measured' },
    },
  };
}
