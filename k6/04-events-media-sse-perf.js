import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import {
  aiHeaders,
  authHeaders,
  checkHealth,
  getAiBaseUrl,
  getBaseUrl,
  getMode,
  setupAuth,
} from './lib/auth.js';
import {
  buildEdgeAiThresholds,
  buildLoadStages,
  buildRestReadThresholds,
  buildSoakThresholds,
  buildWarmupAndMeasuredScenarios,
} from './lib/thresholds.js';
import { createSummaryHandler } from './lib/summary.js';

/**
 * Cluster 4 Performance Test Suite (Gate 5 — k6).
 *
 * Case IDs:
 * - PERF-C4-001: GET /api/v1/events?pageSize=20 (Staging REST Events List)
 * - PERF-C4-002: GET /api/v1/events/stats?windowHours=24 (Staging REST Event Stats)
 * - PERF-C4-003: GET /api/v1/events/:eventId/media (Staging S3 Presigned Media + URL check)
 * - PERF-C4-004: GET /api/v1/events/stream?token=... (Long-lived SSE 10->25 concurrency via k6/04-sse-concurrency.mjs)
 * - PERF-C4-005: POST /pose/fall (Local/Edge AI Fall Detection & FPS)
 * - PERF-C4-006: POST /fire/detect (Local/Edge AI Fire Detection & FPS)
 */

const MODE = getMode();
const TARGET = resolveTarget(MODE);
const RUN_REST = TARGET === 'rest' || TARGET === 'staging' || TARGET === 'all';
const RUN_AI = TARGET === 'ai' || TARGET === 'all';
const AI_SCENARIO = (__ENV.K6_AI_SCENARIO || 'both').toLowerCase();
const VERIFY_S3_RANGE = (__ENV.K6_VERIFY_S3_RANGE || 'false').toLowerCase() === 'true';
const ALLOW_SLOT_BUSY = (__ENV.K6_ALLOW_CONTENTION_503 || 'false').toLowerCase() === 'true';
const THINK_MS = Number(__ENV.K6_THINK_MS ?? (MODE === 'smoke' ? 100 : 250));

const DEFAULT_AI_IMAGE_PATH = '../apps/web/public/images/dashboard/background1.jpg';
const AI_IMAGE_PATH = __ENV.K6_AI_IMAGE_PATH || DEFAULT_AI_IMAGE_PATH;
const AI_IMAGE_MIME = AI_IMAGE_PATH.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg';
const AI_IMAGE_FILENAME = AI_IMAGE_MIME === 'image/png' ? 'frame.png' : 'frame.jpg';
const AI_IMAGE_BYTES = RUN_AI ? open(AI_IMAGE_PATH, 'b') : null;

const eventsListDurationMs = new Trend('events_list_duration_ms', true);
const eventsStatsDurationMs = new Trend('events_stats_duration_ms', true);
const eventsMediaDurationMs = new Trend('events_media_duration_ms', true);
const s3PresignedDurationMs = new Trend('s3_presigned_duration_ms', true);
const poseFallDurationMs = new Trend('pose_fall_duration_ms', true);
const fireDetectDurationMs = new Trend('fire_detect_duration_ms', true);

const eventsListReqs = new Counter('events_list_reqs');
const eventsStatsReqs = new Counter('events_stats_reqs');
const eventsMediaReqs = new Counter('events_media_reqs');
const s3PresignedReqs = new Counter('s3_presigned_reqs');
const poseFallReqs = new Counter('pose_fall_reqs');
const fireDetectReqs = new Counter('fire_detect_reqs');
const poseFallBusyCount = new Counter('pose_fall_provider_busy');
const fireDetectBusyCount = new Counter('fire_detect_provider_busy');

const restMeasuredFailRate = new Rate('rest_measured_fail_rate');
const poseFallInferenceOkRate = new Rate('pose_fall_inference_ok');
const fireDetectInferenceOkRate = new Rate('fire_detect_inference_ok');

function resolveTarget(mode) {
  const explicit = (__ENV.K6_TARGET || '').toLowerCase();
  if (explicit) return explicit;
  if (mode === 'edge' || mode === 'local' || mode === 'stress') return 'ai';
  if (mode === 'smoke' && (__ENV.K6_INCLUDE_AI === 'true' || __ENV.K6_INCLUDE_AI === '1')) {
    return 'all';
  }
  return 'rest';
}

function normalizeApiBaseUrl(rawUrl) {
  const trimmed = rawUrl.replace(/\/$/, '');
  return trimmed.endsWith('/api/v1') ? trimmed : `${trimmed}/api/v1`;
}

function parseDurationSeconds(durationStr) {
  const match = String(durationStr || '')
    .trim()
    .match(/^(\d+(?:\.\d+)?)(ms|s|m|h)$/i);
  if (!match) return 0;
  const value = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'ms') return value / 1000;
  if (unit === 's') return value;
  if (unit === 'm') return value * 60;
  if (unit === 'h') return value * 3600;
  return 0;
}

function sumStagesSeconds(stages) {
  return stages.reduce((acc, s) => acc + parseDurationSeconds(s.duration), 0);
}

function buildRestStages() {
  if (__ENV.TARGET_VUS || __ENV.HOLD_DURATION || __ENV.RAMP_UP || __ENV.RAMP_DOWN) {
    return buildLoadStages(MODE);
  }
  if (MODE === 'staging') {
    // Explicit 15 -> 20 VUs progression inside a single Staging slot
    return [
      { duration: '20s', target: 15 },
      { duration: '45s', target: 15 },
      { duration: '15s', target: 20 },
      { duration: '60s', target: 20 },
      { duration: '15s', target: 0 },
    ];
  }
  return buildLoadStages(MODE);
}

function buildOptionsAndLayout() {
  const scenarios = {};
  const thresholds = {};
  let cursorSec = 0;
  let restMeasuredSec = 0;
  let poseMeasuredSec = 0;
  let fireMeasuredSec = 0;

  if (RUN_REST) {
    const warmupDuration = __ENV.WARMUP_DURATION || (MODE === 'smoke' ? '5s' : '15s');
    const warmupVUs = Number(__ENV.WARMUP_VUS || (MODE === 'smoke' ? 1 : 3));
    const restStages = buildRestStages();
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

    restMeasuredSec = sumStagesSeconds(restStages);
    cursorSec = parseDurationSeconds(warmupDuration) + restMeasuredSec + 2;

    const baseRestThresholds = MODE === 'soak' ? buildSoakThresholds() : buildRestReadThresholds();
    const p95Ms = Number(__ENV.P95_THRESHOLD_MS || 500);
    const maxErr = Number(__ENV.MAX_ERROR_RATE || 0.01);

    Object.assign(thresholds, baseRestThresholds, {
      'http_req_failed{phase:measured}': [`rate<${maxErr}`],
      'http_req_duration{phase:measured}': [`p(95)<${p95Ms}`],
      'http_req_duration{phase:measured,endpoint:events_list}': [`p(95)<${p95Ms}`],
      'http_req_duration{phase:measured,endpoint:events_stats}': [`p(95)<${p95Ms}`],
      'http_req_duration{phase:measured,endpoint:events_media}': [`p(95)<${p95Ms}`],
      'checks{phase:measured}': ['rate>0.99'],
      rest_measured_fail_rate: [`rate<${maxErr}`],
    });
  }

  if (RUN_AI) {
    const aiWarmupDuration = __ENV.AI_WARMUP_DURATION || '5s';
    const aiWarmupSec = parseDurationSeconds(aiWarmupDuration);
    const aiHoldDuration =
      __ENV.AI_HOLD_DURATION || (MODE === 'smoke' ? '10s' : MODE === 'soak' ? '120s' : '30s');
    const aiHoldSec = parseDurationSeconds(aiHoldDuration);
    const aiP95Ms = Number(__ENV.AI_P95_THRESHOLD_MS || (MODE === 'stress' ? 5000 : 2000));

    const runPose = AI_SCENARIO === 'both' || AI_SCENARIO === 'pose';
    const runFire = AI_SCENARIO === 'both' || AI_SCENARIO === 'fire';

    if (runPose) {
      scenarios.pose_warmup = {
        executor: 'constant-vus',
        exec: 'runPoseWarmup',
        vus: 1,
        duration: aiWarmupDuration,
        gracefulStop: '2s',
        startTime: `${cursorSec}s`,
        tags: { phase: 'warmup', endpoint: 'pose_fall' },
      };
      // Leave 1s drain gap so the final warmup request releases the concurrency slot before measured starts
      cursorSec += aiWarmupSec + 1;

      if (MODE === 'stress') {
        const poseStages = [
          { duration: '15s', target: 2 },
          { duration: '20s', target: 4 },
          { duration: '20s', target: 8 },
          { duration: '10s', target: 0 },
        ];
        poseMeasuredSec = sumStagesSeconds(poseStages);
        scenarios.pose_measured = {
          executor: 'ramping-vus',
          exec: 'runPoseMeasured',
          startVUs: 1,
          stages: poseStages,
          startTime: `${cursorSec}s`,
          gracefulRampDown: '5s',
          tags: { phase: 'measured', endpoint: 'pose_fall' },
        };
      } else {
        const poseVUs = Number(__ENV.K6_POSE_VUS || (MODE === 'smoke' ? 1 : 2));
        poseMeasuredSec = aiHoldSec;
        scenarios.pose_measured = {
          executor: 'constant-vus',
          exec: 'runPoseMeasured',
          vus: poseVUs,
          duration: aiHoldDuration,
          startTime: `${cursorSec}s`,
          tags: { phase: 'measured', endpoint: 'pose_fall' },
        };
      }
      cursorSec += poseMeasuredSec + 2;

      thresholds['http_req_duration{phase:measured,endpoint:pose_fall}'] = [`p(95)<${aiP95Ms}`];
      if (!ALLOW_SLOT_BUSY && MODE !== 'stress') {
        thresholds.pose_fall_inference_ok = ['rate>0.95'];
      }
    }

    if (runFire) {
      scenarios.fire_warmup = {
        executor: 'constant-vus',
        exec: 'runFireWarmup',
        vus: 1,
        duration: aiWarmupDuration,
        gracefulStop: '2s',
        startTime: `${cursorSec}s`,
        tags: { phase: 'warmup', endpoint: 'fire_detect' },
      };
      // Leave 1s drain gap so the single-slot fire inference lock is free before measured starts
      cursorSec += aiWarmupSec + 1;

      if (MODE === 'stress') {
        const fireStages = [
          { duration: '15s', target: 1 },
          { duration: '20s', target: 3 },
          { duration: '20s', target: 6 },
          { duration: '10s', target: 0 },
        ];
        fireMeasuredSec = sumStagesSeconds(fireStages);
        scenarios.fire_measured = {
          executor: 'ramping-vus',
          exec: 'runFireMeasured',
          startVUs: 1,
          stages: fireStages,
          startTime: `${cursorSec}s`,
          gracefulRampDown: '5s',
          tags: { phase: 'measured', endpoint: 'fire_detect' },
        };
      } else {
        // FIRE_MAX_CONCURRENT_REQUESTS=1 on ai-service -> default 1 VU avoids instant busy rejections
        const fireVUs = Number(__ENV.K6_FIRE_VUS || 1);
        fireMeasuredSec = aiHoldSec;
        scenarios.fire_measured = {
          executor: 'constant-vus',
          exec: 'runFireMeasured',
          vus: fireVUs,
          duration: aiHoldDuration,
          startTime: `${cursorSec}s`,
          tags: { phase: 'measured', endpoint: 'fire_detect' },
        };
      }
      cursorSec += fireMeasuredSec;

      thresholds['http_req_duration{phase:measured,endpoint:fire_detect}'] = [`p(95)<${aiP95Ms}`];
      if (!ALLOW_SLOT_BUSY && MODE !== 'stress') {
        thresholds.fire_detect_inference_ok = ['rate>0.95'];
      }
    }

    Object.assign(
      thresholds,
      buildEdgeAiThresholds({
        p95Ms: aiP95Ms,
        allowContention503: ALLOW_SLOT_BUSY || MODE === 'stress',
      }),
    );
  }

  return {
    scenarios,
    thresholds,
    layout: { restMeasuredSec, poseMeasuredSec, fireMeasuredSec },
  };
}

const { scenarios, thresholds, layout } = buildOptionsAndLayout();

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
};

function findSampleEventWithMedia(baseUrl, token) {
  const listRes = http.get(`${baseUrl}/events?pageSize=20`, {
    headers: authHeaders(token),
    tags: { endpoint: 'setup_events_list', phase: 'setup' },
    timeout: '15s',
  });
  if (listRes.status !== 200) {
    throw new Error(
      `Setup GET /events?pageSize=20 failed (HTTP ${listRes.status}): ${listRes.body || 'empty body'}`,
    );
  }

  let events = [];
  try {
    const parsed = listRes.json();
    events = Array.isArray(parsed && parsed.data) ? parsed.data : [];
  } catch {
    throw new Error('Setup GET /events?pageSize=20 returned invalid JSON');
  }

  if (events.length === 0) {
    throw new Error('Setup GET /events?pageSize=20 returned 0 events; cannot select eventId');
  }

  const prioritized = events.filter((e) => Boolean(e && e.thumbnailUrl)).concat(events);
  const checked = new Set();

  for (const evt of prioritized) {
    if (!evt || !evt.id || checked.has(evt.id)) continue;
    checked.add(evt.id);

    const mediaRes = http.get(`${baseUrl}/events/${evt.id}/media`, {
      headers: authHeaders(token),
      tags: { endpoint: 'setup_events_media', phase: 'setup' },
      timeout: '10s',
    });
    if (mediaRes.status !== 200) continue;

    try {
      const mediaJson = mediaRes.json();
      const items = Array.isArray(mediaJson && mediaJson.data) ? mediaJson.data : [];
      if (items.length > 0 && items[0].url) {
        return {
          eventId: evt.id,
          mediaCount: items.length,
          hasMedia: true,
        };
      }
    } catch {
      // Try next candidate
    }

    if (checked.size >= 8) break;
  }

  return {
    eventId: events[0].id,
    mediaCount: 0,
    hasMedia: false,
  };
}

export function setup() {
  const rawBaseUrl = getBaseUrl();
  const baseUrl = normalizeApiBaseUrl(rawBaseUrl);
  const aiBaseUrl = getAiBaseUrl();

  let restState = null;
  if (RUN_REST) {
    const auth = setupAuth({ baseUrl, roles: ['caregiver'], probePath: '/auth/me' });
    const token = auth.tokens.caregiver;
    const sampleEvent = findSampleEventWithMedia(baseUrl, token);
    restState = {
      baseUrl,
      provider: auth.provider,
      releaseVersion: auth.releaseVersion,
      token,
      sampleEventId: sampleEvent.eventId,
      sampleMediaCount: sampleEvent.mediaCount,
      sampleHasMedia: sampleEvent.hasMedia,
    };
  }

  let aiState = null;
  if (RUN_AI) {
    if (!AI_IMAGE_BYTES) {
      throw new Error(`Missing AI sample image at ${AI_IMAGE_PATH}`);
    }
    const aiHealth = checkHealth(aiBaseUrl);
    aiState = {
      aiBaseUrl,
      version: aiHealth.version,
      imageBytesLen: AI_IMAGE_BYTES.byteLength,
      hasInternalToken: Boolean(__ENV.AI_INTERNAL_TOKEN),
    };
  }

  return {
    mode: MODE,
    target: TARGET,
    restState,
    aiState,
  };
}

function isValidPresignedUrl(url, expiresAt) {
  if (typeof url !== 'string' || !/^https?:\/\/.+/.test(url)) return false;
  if (expiresAt) {
    const expMs = Date.parse(expiresAt);
    if (Number.isNaN(expMs) || expMs <= Date.now()) return false;
  }
  return true;
}

function executeRestSample(data, phase) {
  const { baseUrl, token, sampleEventId } = data.restState;
  const isMeasured = phase === 'measured';
  const roll = Math.random();

  if (roll < 0.5) {
    const res = http.get(`${baseUrl}/events?pageSize=20`, {
      headers: authHeaders(token),
      tags: { endpoint: 'events_list', caseId: 'PERF-C4-001', phase },
      timeout: '15s',
    });

    const ok = check(
      res,
      {
        'PERF-C4-001 GET /events status 200': (r) => r.status === 200,
        'PERF-C4-001 GET /events has data array & meta.pageSize=20': (r) => {
          try {
            const body = r.json();
            return Array.isArray(body.data) && body.meta && body.meta.pageSize === 20;
          } catch {
            return false;
          }
        },
      },
      { endpoint: 'events_list', phase },
    );

    if (isMeasured) {
      eventsListDurationMs.add(res.timings.duration);
      eventsListReqs.add(1);
      restMeasuredFailRate.add(!(res.status >= 200 && res.status < 400 && ok));
    }
  } else if (roll < 0.75) {
    const res = http.get(`${baseUrl}/events/stats?windowHours=24`, {
      headers: authHeaders(token),
      tags: { endpoint: 'events_stats', caseId: 'PERF-C4-002', phase },
      timeout: '15s',
    });

    const ok = check(
      res,
      {
        'PERF-C4-002 GET /events/stats status 200': (r) => r.status === 200,
        'PERF-C4-002 GET /events/stats has totalEvents & windowHours=24': (r) => {
          try {
            const body = r.json();
            return body.windowHours === 24 && typeof body.totalEvents === 'number';
          } catch {
            return false;
          }
        },
      },
      { endpoint: 'events_stats', phase },
    );

    if (isMeasured) {
      eventsStatsDurationMs.add(res.timings.duration);
      eventsStatsReqs.add(1);
      restMeasuredFailRate.add(!(res.status >= 200 && res.status < 400 && ok));
    }
  } else {
    const res = http.get(`${baseUrl}/events/${sampleEventId}/media`, {
      headers: authHeaders(token),
      tags: { endpoint: 'events_media', caseId: 'PERF-C4-003', phase },
      timeout: '15s',
    });

    let firstMedia = null;
    const ok = check(
      res,
      {
        'PERF-C4-003 GET /events/:id/media status 200': (r) => r.status === 200,
        'PERF-C4-003 GET /events/:id/media valid presigned URL(s)': (r) => {
          try {
            const body = r.json();
            if (!Array.isArray(body.data)) return false;
            if (body.data.length === 0) return true;
            firstMedia = body.data[0];
            return isValidPresignedUrl(firstMedia.url, firstMedia.expiresAt);
          } catch {
            return false;
          }
        },
      },
      { endpoint: 'events_media', phase },
    );

    if (isMeasured) {
      eventsMediaDurationMs.add(res.timings.duration);
      eventsMediaReqs.add(1);
      restMeasuredFailRate.add(!(res.status >= 200 && res.status < 400 && ok));
    }

    if (VERIFY_S3_RANGE && firstMedia && firstMedia.url) {
      const s3Res = http.get(firstMedia.url, {
        headers: { Range: 'bytes=0-511' },
        tags: { endpoint: 's3_presigned_range', caseId: 'PERF-C4-003', phase },
        timeout: '10s',
      });
      check(
        s3Res,
        {
          'PERF-C4-003 S3 presigned Range GET 200/206': (r) => r.status === 200 || r.status === 206,
        },
        { endpoint: 's3_presigned_range', phase },
      );
      if (isMeasured) {
        s3PresignedDurationMs.add(s3Res.timings.duration);
        s3PresignedReqs.add(1);
      }
    }
  }

  if (THINK_MS > 0) {
    sleep((THINK_MS * (0.8 + Math.random() * 0.4)) / 1000);
  }
}

function executePoseFall(data, phase) {
  const { aiBaseUrl } = data.aiState;
  const isMeasured = phase === 'measured';
  const cameraSlot = ((__VU - 1) % 8) + 1;
  const frameId = `k6-pose-${__VU}-${__ITER}-${Date.now()}`;

  const formData = {
    image: http.file(AI_IMAGE_BYTES, AI_IMAGE_FILENAME, AI_IMAGE_MIME),
    trackId: `k6-track-vu-${__VU}`,
    cameraSlug: `cam-pose-perf-${cameraSlot}`,
    frameTimestamp: new Date().toISOString(),
    frameId,
    sourceSessionId: 'k6-perf-c4',
  };

  const res = http.post(`${aiBaseUrl}/pose/fall`, formData, {
    headers: aiHeaders(),
    tags: { endpoint: 'pose_fall', caseId: 'PERF-C4-005', phase },
    timeout: '15s',
  });

  let parsed = null;
  try {
    parsed = res.json();
  } catch {
    parsed = null;
  }

  const errorCode = parsed && parsed.error ? parsed.error.code : null;
  const inferenceOk = Boolean(res.status === 200 && parsed && parsed.state && !errorCode);

  check(
    res,
    {
      'PERF-C4-005 POST /pose/fall HTTP 200': (r) => r.status === 200,
      'PERF-C4-005 POST /pose/fall valid FallResponse': () =>
        Boolean(parsed && parsed.trackId && parsed.state),
      'PERF-C4-005 POST /pose/fall inference ok': () =>
        inferenceOk || (ALLOW_SLOT_BUSY && errorCode === 'PROVIDER_UNAVAILABLE'),
    },
    { endpoint: 'pose_fall', phase },
  );

  if (isMeasured) {
    poseFallDurationMs.add(res.timings.duration);
    poseFallReqs.add(1);
    poseFallInferenceOkRate.add(inferenceOk);
    if (errorCode === 'PROVIDER_UNAVAILABLE') {
      poseFallBusyCount.add(1);
    }
  }
}

function executeFireDetect(data, phase) {
  const { aiBaseUrl } = data.aiState;
  const isMeasured = phase === 'measured';
  // Keep distinct cameraSlug per VU (<= 16) so timestamps remain strictly monotonic per camera
  const cameraSlot = ((__VU - 1) % 16) + 1;
  const frameId = `k6-fire-${__VU}-${__ITER}-${Date.now()}`;

  const formData = {
    image: http.file(AI_IMAGE_BYTES, AI_IMAGE_FILENAME, AI_IMAGE_MIME),
    cameraSlug: `cam-fire-perf-${cameraSlot}`,
    frameTimestamp: new Date().toISOString(),
    frameId,
    sourceSessionId: 'k6-perf-c4',
  };

  const res = http.post(`${aiBaseUrl}/fire/detect`, formData, {
    headers: aiHeaders(),
    tags: { endpoint: 'fire_detect', caseId: 'PERF-C4-006', phase },
    timeout: '15s',
  });

  let parsed = null;
  try {
    parsed = res.json();
  } catch {
    parsed = null;
  }

  const errorCode = parsed && parsed.error ? parsed.error.code : null;
  const reason = parsed ? parsed.reason : null;
  const preflightRejected =
    reason === 'STALE_FRAME' ||
    reason === 'OUT_OF_ORDER' ||
    reason === 'REPLAY' ||
    reason === 'INFERENCE_ERROR';
  const inferenceOk = Boolean(
    res.status === 200 && parsed && reason && !errorCode && !preflightRejected,
  );

  check(
    res,
    {
      'PERF-C4-006 POST /fire/detect HTTP 200': (r) => r.status === 200,
      'PERF-C4-006 POST /fire/detect valid FireResponse': () =>
        Boolean(parsed && parsed.reason && typeof parsed.requiredFrames === 'number'),
      'PERF-C4-006 POST /fire/detect inference ok': () =>
        inferenceOk || (ALLOW_SLOT_BUSY && errorCode === 'PROVIDER_UNAVAILABLE'),
    },
    { endpoint: 'fire_detect', phase },
  );

  if (isMeasured) {
    fireDetectDurationMs.add(res.timings.duration);
    fireDetectReqs.add(1);
    fireDetectInferenceOkRate.add(inferenceOk);
    if (errorCode === 'PROVIDER_UNAVAILABLE') {
      fireDetectBusyCount.add(1);
    }
  }
}

export function runRestWarmup(data) {
  executeRestSample(data, 'warmup');
}

export function runRestMeasured(data) {
  executeRestSample(data, 'measured');
}

export function runPoseWarmup(data) {
  executePoseFall(data, 'warmup');
}

export function runPoseMeasured(data) {
  executePoseFall(data, 'measured');
}

export function runFireWarmup(data) {
  executeFireDetect(data, 'warmup');
}

export function runFireMeasured(data) {
  executeFireDetect(data, 'measured');
}

const baseSummaryHandler = createSummaryHandler({
  suiteId: 'PERF-C4',
  scriptName: '04-events-media-sse-perf.js',
});

function pickTrendValues(metrics, name) {
  const m = metrics && metrics[name];
  if (!m || !m.values) return null;
  const v = m.values;
  return {
    avg: v.avg ?? null,
    min: v.min ?? null,
    p50: v.med ?? v['p(50)'] ?? null,
    p90: v['p(90)'] ?? null,
    p95: v['p(95)'] ?? null,
    p99: v['p(99)'] ?? null,
    max: v.max ?? null,
  };
}

function pickCount(metrics, name) {
  const m = metrics && metrics[name];
  return m && m.values ? m.values.count || 0 : 0;
}

function pickRate(metrics, name) {
  const m = metrics && metrics[name];
  return m && m.values ? (m.values.rate ?? null) : null;
}

function fmt(val, suffix = '') {
  if (typeof val !== 'number' || Number.isNaN(val)) return 'n/a';
  return `${val.toFixed(2)}${suffix}`;
}

export function handleSummary(data) {
  const baseOut = baseSummaryHandler(data);
  const metrics = data.metrics || {};

  const restListCount = pickCount(metrics, 'events_list_reqs');
  const restStatsCount = pickCount(metrics, 'events_stats_reqs');
  const restMediaCount = pickCount(metrics, 'events_media_reqs');
  const s3RangeCount = pickCount(metrics, 's3_presigned_reqs');
  const poseCount = pickCount(metrics, 'pose_fall_reqs');
  const fireCount = pickCount(metrics, 'fire_detect_reqs');

  const perEndpoint = {};
  if (RUN_REST) {
    const restTotal = restListCount + restStatsCount + restMediaCount;
    const wSec = layout.restMeasuredSec || 1;
    perEndpoint['PERF-C4-001_events_list'] = {
      requests: restListCount,
      rps: restListCount / wSec,
      latencyMs: pickTrendValues(metrics, 'events_list_duration_ms'),
    };
    perEndpoint['PERF-C4-002_events_stats'] = {
      requests: restStatsCount,
      rps: restStatsCount / wSec,
      latencyMs: pickTrendValues(metrics, 'events_stats_duration_ms'),
    };
    perEndpoint['PERF-C4-003_events_media'] = {
      requests: restMediaCount,
      rps: restMediaCount / wSec,
      latencyMs: pickTrendValues(metrics, 'events_media_duration_ms'),
    };
    if (s3RangeCount > 0) {
      perEndpoint['PERF-C4-003_s3_presigned_range'] = {
        requests: s3RangeCount,
        rps: s3RangeCount / wSec,
        latencyMs: pickTrendValues(metrics, 's3_presigned_duration_ms'),
      };
    }
    perEndpoint._restMeasuredAggregate = {
      requests: restTotal,
      measuredWindowSec: wSec,
      rps: restTotal / wSec,
      failRate: pickRate(metrics, 'rest_measured_fail_rate'),
    };
  }

  if (RUN_AI) {
    if (poseCount > 0 || AI_SCENARIO === 'both' || AI_SCENARIO === 'pose') {
      const pSec = layout.poseMeasuredSec || 1;
      perEndpoint['PERF-C4-005_pose_fall'] = {
        requests: poseCount,
        measuredWindowSec: pSec,
        fps: poseCount / pSec,
        inferenceOkRate: pickRate(metrics, 'pose_fall_inference_ok'),
        providerBusyCount: pickCount(metrics, 'pose_fall_provider_busy'),
        latencyMs: pickTrendValues(metrics, 'pose_fall_duration_ms'),
      };
    }
    if (fireCount > 0 || AI_SCENARIO === 'both' || AI_SCENARIO === 'fire') {
      const fSec = layout.fireMeasuredSec || 1;
      perEndpoint['PERF-C4-006_fire_detect'] = {
        requests: fireCount,
        measuredWindowSec: fSec,
        fps: fireCount / fSec,
        inferenceOkRate: pickRate(metrics, 'fire_detect_inference_ok'),
        providerBusyCount: pickCount(metrics, 'fire_detect_provider_busy'),
        latencyMs: pickTrendValues(metrics, 'fire_detect_duration_ms'),
      };
    }
  }

  const extraLines = ['--- Cluster 4 Measured Breakdown (excludes warmup/setup) ---'];
  for (const [key, item] of Object.entries(perEndpoint)) {
    if (key === '_restMeasuredAggregate') {
      extraLines.push(
        `REST Total : reqs=${item.requests} window=${item.measuredWindowSec}s RPS=${fmt(item.rps)} failRate=${fmt((item.failRate || 0) * 100, '%')}`,
      );
      continue;
    }
    const lat = item.latencyMs || {};
    const rateLabel =
      typeof item.fps === 'number' ? `FPS=${fmt(item.fps)}` : `RPS=${fmt(item.rps)}`;
    extraLines.push(
      `${key.padEnd(30)} | reqs=${String(item.requests).padStart(4)} | ${rateLabel.padEnd(10)} | p50=${fmt(lat.p50, 'ms')} p90=${fmt(lat.p90, 'ms')} p95=${fmt(lat.p95, 'ms')} p99=${fmt(lat.p99, 'ms')}`,
    );
  }
  extraLines.push('------------------------------------------------------------', '');

  const outPath = __ENV.K6_SUMMARY_OUT || '';
  const outputs = {
    stdout: `${baseOut.stdout}${extraLines.join('\n')}`,
  };

  if (outPath && baseOut[outPath]) {
    const parsed = JSON.parse(baseOut[outPath]);
    parsed.target = TARGET;
    parsed.aiBaseUrl = RUN_AI ? getAiBaseUrl() : null;
    parsed.measuredBreakdown = perEndpoint;
    outputs[outPath] = JSON.stringify(parsed, null, 2);
  }

  return outputs;
}
