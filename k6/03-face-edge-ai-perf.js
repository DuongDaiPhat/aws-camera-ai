import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import {
  aiHeaders,
  authHeaders,
  getAiBaseUrl,
  getBaseUrl,
  getMode,
  setupAuth,
} from './lib/auth.js';
import { createSummaryHandler } from './lib/summary.js';
import {
  buildEdgeAiThresholds,
  buildLoadStages,
  buildRestReadThresholds,
  buildSoakThresholds,
  buildWarmupAndMeasuredScenarios,
} from './lib/thresholds.js';

/**
 * Cluster 3 Performance Test Script — Face Recognition REST & Edge AI Concurrency/Backpressure.
 *
 * Covers:
 * - Staging REST Load (`GET /api/v1/known-faces`, caregiver role via `setupAuth` once in `setup()`).
 *   Zero IndexFaces / DeleteFaces calls on GET.
 * - Edge/Local AI Concurrency & Saturation (`POST /face/assess` on `:8000` with `aiHeaders()`).
 *   Correlates steady vs 503 saturation against:
 *   - Orchestrator per-camera gate: `FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA=1`
 *   - AI Service BoundedSemaphore & wait timeout: `FACE_MAX_CONCURRENT`, `face_acquire_timeout_seconds=1.5`
 *   - AI Service CPU thread cap: `FACE_CPU_THREADS=1`
 *
 * Supported env vars:
 * - `K6_SCENARIO=staging_rest|edge_concurrency|both` (default: `both`)
 * - `K6_MODE=smoke|demo|staging|soak|stress` (default: `staging`)
 * - `K6_EDGE_PROFILE=steady|saturation|both` (default: `steady` in smoke/demo/staging/soak, `both` in stress)
 * - `K6_CAMERA_MODE=single|multi|mixed` (default: `mixed` during saturation, `single` during steady)
 * - `FACE_IMAGE` (optional path; defaults to tracked fixture crop)
 */

const SCENARIO = (__ENV.K6_SCENARIO || 'both').toLowerCase();
const VALID_SCENARIOS = new Set(['staging_rest', 'edge_concurrency', 'both']);
if (!VALID_SCENARIOS.has(SCENARIO)) {
  throw new Error(
    `Invalid K6_SCENARIO="${SCENARIO}". Expected one of: staging_rest, edge_concurrency, both.`,
  );
}

const MODE = getMode();
const VALID_MODES = new Set(['smoke', 'demo', 'staging', 'soak', 'stress']);
if (!VALID_MODES.has(MODE)) {
  throw new Error(
    `Invalid K6_MODE="${MODE}". Expected one of: smoke, demo, staging, soak, stress.`,
  );
}

const DEFAULT_EDGE_PROFILE = MODE === 'stress' ? 'both' : 'steady';
const EDGE_PROFILE = (__ENV.K6_EDGE_PROFILE || DEFAULT_EDGE_PROFILE).toLowerCase();
const VALID_EDGE_PROFILES = new Set(['steady', 'saturation', 'both']);
if (!VALID_EDGE_PROFILES.has(EDGE_PROFILE)) {
  throw new Error(
    `Invalid K6_EDGE_PROFILE="${EDGE_PROFILE}". Expected one of: steady, saturation, both.`,
  );
}

const CAMERA_MODE = (__ENV.K6_CAMERA_MODE || 'mixed').toLowerCase();

const RUN_STAGING_REST = SCENARIO === 'staging_rest' || SCENARIO === 'both';
const RUN_EDGE_AI = SCENARIO === 'edge_concurrency' || SCENARIO === 'both';
const RUN_EDGE_STEADY = RUN_EDGE_AI && (EDGE_PROFILE === 'steady' || EDGE_PROFILE === 'both');
const RUN_EDGE_SATURATION =
  RUN_EDGE_AI && (EDGE_PROFILE === 'saturation' || EDGE_PROFILE === 'both');

const DEFAULT_FACE_IMAGE =
  '../docs/test/FACE_TEST6_2026-11-23/evidence/crops/TC02-no-glasses-final-1795410461.084077-hx9jgm-r1.png';
const FACE_IMAGE_PATH = __ENV.FACE_IMAGE || DEFAULT_FACE_IMAGE;
const FACE_IMAGE_BYTES = RUN_EDGE_AI ? open(FACE_IMAGE_PATH, 'b') : null;

const EXPECTED_MODEL_VERSION = __ENV.FACE_GATE_MODEL_VERSION || 'yunet-2023mar-w600k-r50';
const STEADY_RATE = Number(__ENV.EDGE_STEADY_RPS || (MODE === 'smoke' ? 1 : 2));
const STEADY_DURATION = __ENV.EDGE_STEADY_DURATION || (MODE === 'smoke' ? '15s' : '60s');

// Required custom metrics for Edge AI + REST observability
const face200Count = new Counter('face_200_count');
const face503Count = new Counter('face_503_count');
const faceOtherErrorCount = new Counter('face_other_error_count');
const faceAssessDuration = new Trend('face_assess_duration', true);
const knownFacesDuration = new Trend('known_faces_duration', true);

function parseDurationSeconds(durationStr) {
  const match = String(durationStr)
    .trim()
    .match(/^(\d+(?:\.\d+)?)(ms|s|m|h)$/);
  if (!match) return 0;
  const val = Number(match[1]);
  const unit = match[2];
  if (unit === 'ms') return val / 1000;
  if (unit === 's') return val;
  if (unit === 'm') return val * 60;
  if (unit === 'h') return val * 3600;
  return 0;
}

function stagesDurationSeconds(stages) {
  return stages.reduce((acc, s) => acc + parseDurationSeconds(s.duration), 0);
}

function buildRestStages() {
  if (MODE === 'staging') {
    return [
      { duration: __ENV.RAMP_UP || '15s', target: 10 },
      { duration: '30s', target: 10 },
      { duration: '15s', target: 20 },
      { duration: __ENV.HOLD_DURATION || '60s', target: Number(__ENV.TARGET_VUS || 20) },
      { duration: __ENV.RAMP_DOWN || '15s', target: 0 },
    ];
  }
  return buildLoadStages(MODE);
}

function buildSaturationStages() {
  if (MODE === 'smoke') {
    return [
      { duration: '5s', target: 2 },
      { duration: '10s', target: 6 },
      { duration: '5s', target: 0 },
    ];
  }
  return [
    { duration: '15s', target: 2 },
    { duration: '20s', target: 10 },
    { duration: '25s', target: 25 },
    { duration: '25s', target: 50 },
    { duration: '10s', target: 0 },
  ];
}

function buildScenarios() {
  const scenarios = {};
  let nextOffsetSec = 0;

  if (RUN_STAGING_REST) {
    const restStages = buildRestStages();
    const warmupDuration = MODE === 'smoke' ? '5s' : '15s';
    const warmupVUs = MODE === 'smoke' ? 1 : 3;
    const restScenarios = buildWarmupAndMeasuredScenarios({
      mode: MODE,
      warmupDuration,
      warmupVUs,
      stages: restStages,
      warmupExec: 'runRestWarmup',
      measuredExec: 'runRestMeasured',
    });
    scenarios.rest_warmup = restScenarios.warmup;
    scenarios.rest_measured = restScenarios.measured;
    nextOffsetSec += parseDurationSeconds(warmupDuration) + stagesDurationSeconds(restStages) + 5;
  }

  if (RUN_EDGE_STEADY) {
    scenarios.edge_steady = {
      executor: 'constant-arrival-rate',
      exec: 'runEdgeSteady',
      rate: STEADY_RATE,
      timeUnit: '1s',
      duration: STEADY_DURATION,
      preAllocatedVUs: Math.max(2, STEADY_RATE * 2),
      maxVUs: Math.max(4, STEADY_RATE * 4),
      startTime: `${nextOffsetSec}s`,
      tags: { endpoint: 'face_assess', phase: 'edge_steady' },
    };
    nextOffsetSec += parseDurationSeconds(STEADY_DURATION) + 5;
  }

  if (RUN_EDGE_SATURATION) {
    const satStages = buildSaturationStages();
    scenarios.edge_saturation = {
      executor: 'ramping-vus',
      exec: 'runEdgeSaturation',
      startVUs: 0,
      stages: satStages,
      gracefulRampDown: '10s',
      startTime: `${nextOffsetSec}s`,
      tags: { endpoint: 'face_assess', phase: 'edge_saturation' },
    };
  }

  return scenarios;
}

function buildThresholds() {
  const thresholds = {};

  if (RUN_STAGING_REST) {
    const restBase = MODE === 'soak' ? buildSoakThresholds() : buildRestReadThresholds();
    if (!RUN_EDGE_SATURATION) {
      Object.assign(thresholds, restBase);
    }
    thresholds['http_req_failed{endpoint:known_faces,phase:measured}'] = restBase.http_req_failed;
    thresholds['http_req_duration{endpoint:known_faces,phase:measured}'] =
      restBase.http_req_duration;
    thresholds['http_reqs{endpoint:known_faces,phase:measured}'] = ['count>0'];
    thresholds['http_reqs{endpoint:known_faces,phase:warmup}'] = ['count>0'];
    thresholds['checks{endpoint:known_faces,phase:measured}'] = restBase.checks;
    thresholds['known_faces_duration{phase:measured}'] = restBase.http_req_duration;
  }

  if (RUN_EDGE_AI) {
    const edgeBase = buildEdgeAiThresholds({
      p95Ms: RUN_EDGE_SATURATION ? 15000 : 2000,
      allowContention503: RUN_EDGE_SATURATION,
    });
    if (!RUN_STAGING_REST) {
      Object.assign(thresholds, edgeBase);
    }
    thresholds.face_other_error_count = ['count==0'];

    if (RUN_EDGE_STEADY) {
      thresholds['http_req_failed{endpoint:face_assess,phase:edge_steady}'] = ['rate<0.01'];
      thresholds['http_reqs{endpoint:face_assess,phase:edge_steady}'] = ['count>0'];
      thresholds['face_assess_duration{phase:edge_steady}'] = [
        `p(95)<${Number(__ENV.P95_THRESHOLD_MS || 2000)}`,
      ];
      thresholds['face_200_count{phase:edge_steady}'] = ['count>0'];
      thresholds['face_503_count{phase:edge_steady}'] = ['count==0'];
      thresholds['face_other_error_count{phase:edge_steady}'] = ['count==0'];
    }

    if (RUN_EDGE_SATURATION) {
      thresholds['http_reqs{endpoint:face_assess,phase:edge_saturation}'] = ['count>0'];
      thresholds['face_assess_duration{phase:edge_saturation}'] = ['p(95)<15000'];
      thresholds['face_200_count{phase:edge_saturation}'] = ['count>0'];
      thresholds['face_503_count{phase:edge_saturation}'] =
        MODE === 'smoke' ? ['count>=0'] : ['count>0'];
      thresholds['face_other_error_count{phase:edge_saturation}'] = ['count==0'];
    }
  }

  return thresholds;
}

export const options = {
  scenarios: buildScenarios(),
  thresholds: buildThresholds(),
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function assessFace(aiBaseUrl, cameraSlug, phase) {
  const tags = { endpoint: 'face_assess', phase, cameraSlug };
  return http.post(
    `${aiBaseUrl}/face/assess`,
    {
      image: http.file(FACE_IMAGE_BYTES, 'face.png', 'image/png'),
      includeEmbedding: 'true',
    },
    {
      headers: aiHeaders(),
      tags,
      timeout: __ENV.FACE_ASSESS_TIMEOUT || '10s',
    },
  );
}

export function setup() {
  const aiBaseUrl = getAiBaseUrl();
  let authData = {
    baseUrl: getBaseUrl(),
    aiBaseUrl,
    mode: MODE,
    provider: 'none',
    releaseVersion: 'unknown',
    tokens: {},
  };

  if (RUN_STAGING_REST) {
    authData = setupAuth({ roles: ['caregiver'] });
  }

  if (RUN_EDGE_AI) {
    const healthRes = http.get(`${aiBaseUrl}/health`, {
      tags: { endpoint: 'ai_health', phase: 'setup' },
      timeout: '10s',
    });
    if (healthRes.status !== 200) {
      throw new Error(
        `AI Service health check failed (HTTP ${healthRes.status}) at ${aiBaseUrl}/health`,
      );
    }

    // PERF-C3-003: Warm-up model and verify 512-dim ArcFace embedding contract before measured runs.
    const warmupRes = assessFace(aiBaseUrl, 'cam-warmup', 'setup');
    let body = {};
    try {
      body = warmupRes.json() || {};
    } catch {
      body = {};
    }
    if (
      warmupRes.status !== 200 ||
      body.passed !== true ||
      body.gateStatus !== 'READY' ||
      body.embeddingDim !== 512 ||
      body.modelVersion !== EXPECTED_MODEL_VERSION
    ) {
      throw new Error(
        `Edge AI warm-up failed (HTTP ${warmupRes.status}): passed=${body.passed}, gateStatus=${body.gateStatus}, embeddingDim=${body.embeddingDim}, modelVersion=${body.modelVersion}`,
      );
    }
  }

  return {
    ...authData,
    scenario: SCENARIO,
    edgeProfile: EDGE_PROFILE,
  };
}

function executeKnownFacesGet(data, phase) {
  const token = data.tokens && data.tokens.caregiver;
  const tags = { endpoint: 'known_faces', phase };
  const res = http.get(`${data.baseUrl}/known-faces`, {
    headers: authHeaders(token),
    tags,
    timeout: '10s',
  });

  knownFacesDuration.add(res.timings.duration, { phase });

  check(
    res,
    {
      'GET /known-faces returns HTTP 200': (r) => r.status === 200,
      'GET /known-faces returns data array': (r) => {
        try {
          const payload = r.json();
          return payload && Array.isArray(payload.data);
        } catch {
          return false;
        }
      },
    },
    tags,
  );
}

export function runRestWarmup(data) {
  executeKnownFacesGet(data, 'warmup');
  sleep(0.5);
}

export function runRestMeasured(data) {
  executeKnownFacesGet(data, 'measured');
  sleep(0.5);
}

function recordEdgeOutcome(res, cameraSlug, phase, allow503) {
  const metricTags = { phase, cameraSlug };
  faceAssessDuration.add(res.timings.duration, metricTags);

  if (res.status === 200) {
    face200Count.add(1, metricTags);
    check(
      res,
      {
        'POST /face/assess 200 has READY R50 embedding': (r) => {
          try {
            const j = r.json();
            return (
              j &&
              j.passed === true &&
              j.gateStatus === 'READY' &&
              j.embeddingDim === 512 &&
              j.modelVersion === EXPECTED_MODEL_VERSION
            );
          } catch {
            return false;
          }
        },
      },
      { endpoint: 'face_assess', phase, cameraSlug },
    );
    return;
  }

  if (res.status === 503) {
    face503Count.add(1, metricTags);
    if (allow503) {
      check(
        res,
        {
          'POST /face/assess 503 is controlled backpressure': (r) => {
            try {
              return r.json('detail') === 'PROVIDER_UNAVAILABLE';
            } catch {
              return false;
            }
          },
        },
        { endpoint: 'face_assess', phase, cameraSlug },
      );
    } else {
      check(
        res,
        { 'unexpected 503 during steady load': () => false },
        { endpoint: 'face_assess', phase, cameraSlug },
      );
    }
    return;
  }

  faceOtherErrorCount.add(1, metricTags);
  check(
    res,
    { 'POST /face/assess had unexpected non-200/503 status': () => false },
    { endpoint: 'face_assess', phase, cameraSlug },
  );
}

export function runEdgeSteady(data) {
  const cameraSlug = 'cam-front-door';
  const res = assessFace(data.aiBaseUrl, cameraSlug, 'edge_steady');
  recordEdgeOutcome(res, cameraSlug, 'edge_steady', false);
}

function pickSaturationCameraSlug() {
  if (CAMERA_MODE === 'single') {
    return 'cam-front-door';
  }
  if (CAMERA_MODE === 'multi') {
    return `cam-${((__VU - 1) % 4) + 1}`;
  }
  // mixed: 50% single camera contention (FACE_MAX_CONCURRENT_ASSESS_PER_CAMERA=1), 50% multi-camera
  return __VU % 2 === 1 ? 'cam-front-door' : `cam-${((__VU - 1) % 4) + 1}`;
}

export function runEdgeSaturation(data) {
  const cameraSlug = pickSaturationCameraSlug();
  const res = assessFace(data.aiBaseUrl, cameraSlug, 'edge_saturation');
  recordEdgeOutcome(res, cameraSlug, 'edge_saturation', true);
}

const baseSummaryHandler = createSummaryHandler({
  suiteId: 'PERF-C3',
  scriptName: '03-face-edge-ai-perf.js',
});

function summarizeTrend(values) {
  if (!values) return null;
  return {
    avg: values.avg ?? null,
    min: values.min ?? null,
    p50: values.med ?? values['p(50)'] ?? null,
    p90: values['p(90)'] ?? null,
    p95: values['p(95)'] ?? null,
    p99: values['p(99)'] ?? null,
    max: values.max ?? null,
  };
}

export function handleSummary(data) {
  const outputs = baseSummaryHandler(data);
  const outPath = __ENV.K6_SUMMARY_OUT || '';

  const m = data.metrics || {};
  const customMetrics = {
    face_200_count:
      (m.face_200_count && m.face_200_count.values && m.face_200_count.values.count) || 0,
    face_503_count:
      (m.face_503_count && m.face_503_count.values && m.face_503_count.values.count) || 0,
    face_other_error_count:
      (m.face_other_error_count &&
        m.face_other_error_count.values &&
        m.face_other_error_count.values.count) ||
      0,
    face_assess_duration: summarizeTrend(m.face_assess_duration && m.face_assess_duration.values),
    known_faces_duration: summarizeTrend(m.known_faces_duration && m.known_faces_duration.values),
  };

  const phaseBreakdown = {};
  for (const [metricKey, metricObj] of Object.entries(m)) {
    if (metricKey.includes('{') && metricObj && metricObj.values) {
      phaseBreakdown[metricKey] = metricObj.values;
    }
  }

  const extraLines = [
    `Scenario   : ${SCENARIO} (edgeProfile=${EDGE_PROFILE}, cameraMode=${CAMERA_MODE})`,
    `Face AI    : 200=${customMetrics.face_200_count} | 503=${customMetrics.face_503_count} | otherErr=${customMetrics.face_other_error_count}`,
  ];
  if (customMetrics.face_assess_duration) {
    const fd = customMetrics.face_assess_duration;
    extraLines.push(
      `Assess ms  : p50=${fd.p50?.toFixed(2) ?? 'n/a'} p90=${fd.p90?.toFixed(2) ?? 'n/a'} p95=${fd.p95?.toFixed(2) ?? 'n/a'} p99=${fd.p99?.toFixed(2) ?? 'n/a'}`,
    );
  }
  if (customMetrics.known_faces_duration) {
    const kd = customMetrics.known_faces_duration;
    extraLines.push(
      `KnownFaces : p50=${kd.p50?.toFixed(2) ?? 'n/a'} p90=${kd.p90?.toFixed(2) ?? 'n/a'} p95=${kd.p95?.toFixed(2) ?? 'n/a'} p99=${kd.p99?.toFixed(2) ?? 'n/a'}`,
    );
  }
  outputs.stdout = `${outputs.stdout}${extraLines.join('\n')}\n`;

  if (outPath && outputs[outPath]) {
    const parsed = JSON.parse(outputs[outPath]);
    parsed.aiBaseUrl = getAiBaseUrl();
    parsed.scenario = SCENARIO;
    parsed.edgeProfile = EDGE_PROFILE;
    parsed.cameraMode = CAMERA_MODE;
    parsed.customMetrics = customMetrics;
    parsed.phaseBreakdown = phaseBreakdown;
    outputs[outPath] = JSON.stringify(parsed, null, 2);
  }

  return outputs;
}
