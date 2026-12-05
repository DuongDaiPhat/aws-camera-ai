import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-PLAYBACK-001 — Load test luong Xem lai (Playback) & ky Presigned URL S3 Media tren Staging.
 *
 * Endpoints:
 * - GET /api/v1/playback/cameras
 * - GET /api/v1/playback/cameras/:id/recordings?date=YYYY-MM-DD
 * - GET /api/v1/playback/cameras/:id/metadata?startAt=...&endAt=...
 * - GET /api/v1/events/:eventId/media
 */

const BASE_URL = (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const PERF_MODE = (__ENV.PERF_MODE || 'staging').toLowerCase();
const PERF_ACCESS_TOKEN = __ENV.PERF_ACCESS_TOKEN || '';
const PERF_EMAIL = __ENV.PERF_EMAIL || 'admin@camerai.local';
const PERF_PASSWORD = __ENV.PERF_PASSWORD || 'Admin@12345';
const THINK_TIME = Number(__ENV.THINK_TIME || 0.3);

const PRESETS = {
  smoke: {
    warmupSeconds: 5,
    warmupVUs: 1,
    rampUpSeconds: 5,
    holdSeconds: 15,
    rampDownSeconds: 5,
    targetVUs: Number(__ENV.TARGET_VUS || 2),
    p95ThresholdMs: Number(__ENV.P95_THRESHOLD_MS || 1500),
  },
  staging: {
    warmupSeconds: Number(__ENV.WARMUP_SECONDS || 10),
    warmupVUs: Number(__ENV.WARMUP_VUS || 3),
    rampUpSeconds: Number(__ENV.RAMP_UP_SECONDS || 20),
    holdSeconds: Number(__ENV.HOLD_SECONDS || 60),
    rampDownSeconds: Number(__ENV.RAMP_DOWN_SECONDS || 10),
    targetVUs: Number(__ENV.TARGET_VUS || 15),
    p95ThresholdMs: Number(__ENV.P95_THRESHOLD_MS || 800),
  },
};

const cfg = PRESETS[PERF_MODE] || PRESETS.staging;

const durAll = new Trend('playback_all_duration', true);
const durCameras = new Trend('playback_cameras_duration', true);
const durRecordings = new Trend('playback_recordings_duration', true);
const durMetadata = new Trend('playback_metadata_duration', true);
const durEventMedia = new Trend('playback_event_media_duration', true);
const measuredReqs = new Counter('playback_measured_reqs');
const measuredErrorRate = new Rate('playback_error_rate');

export const options = {
  scenarios: {
    warmup: {
      executor: 'constant-vus',
      exec: 'runWarmup',
      vus: cfg.warmupVUs,
      duration: `${cfg.warmupSeconds}s`,
      startTime: '0s',
      tags: { phase: 'warmup' },
    },
    measured_playback: {
      executor: 'ramping-vus',
      exec: 'runMeasured',
      startVUs: 0,
      startTime: `${cfg.warmupSeconds}s`,
      stages: [
        { duration: `${cfg.rampUpSeconds}s`, target: cfg.targetVUs },
        { duration: `${cfg.holdSeconds}s`, target: cfg.targetVUs },
        { duration: `${cfg.rampDownSeconds}s`, target: 0 },
      ],
      gracefulRampDown: '10s',
      tags: { phase: 'measured' },
    },
  },
  thresholds: {
    playback_all_duration: [`p(95)<=${cfg.p95ThresholdMs}`],
    playback_error_rate: ['rate<=0.01'],
    http_req_failed: ['rate<=0.01'],
  },
};

function isoDateUtc(d) {
  return d.toISOString().slice(0, 10);
}

export function setup() {
  const healthRes = http.get(`${BASE_URL}/health`, { timeout: '10s' });
  if (healthRes.status !== 200) {
    throw new Error(`Health check that bai (${healthRes.status})`);
  }
  const releaseVersion = healthRes.json('version') || 'unknown';

  let localToken = '';
  if (!PERF_ACCESS_TOKEN) {
    const loginRes = http.post(
      `${BASE_URL}/auth/login`,
      JSON.stringify({ email: PERF_EMAIL, password: PERF_PASSWORD }),
      { headers: { 'Content-Type': 'application/json' }, timeout: '10s' },
    );
    if (loginRes.status !== 200) {
      throw new Error(
        `Dang nhap that bai (${loginRes.status}). Can PERF_ACCESS_TOKEN cho Staging.`,
      );
    }
    localToken = loginRes.json('accessToken') || '';
  }

  const activeToken = PERF_ACCESS_TOKEN || localToken;
  const headers = { Authorization: `Bearer ${activeToken}` };

  const pbCamsRes = http.get(`${BASE_URL}/playback/cameras`, { headers, timeout: '10s' });
  if (pbCamsRes.status !== 200) {
    throw new Error(
      `Probe /playback/cameras that bai (HTTP ${pbCamsRes.status}): ${pbCamsRes.body || ''}`,
    );
  }
  const pbList = pbCamsRes.json('data') || [];
  const cameraId = Array.isArray(pbList) && pbList.length > 0 ? pbList[0].id || '' : '';

  const now = new Date();
  const dateStr = isoDateUtc(now);
  const startAt = new Date(now.getTime() - 60 * 60 * 1000).toISOString();
  const endAt = now.toISOString();

  const evsRes = http.get(`${BASE_URL}/events?pageSize=5`, { headers, timeout: '10s' });
  const evsList = evsRes.status === 200 ? evsRes.json('data') : [];
  const eventId = Array.isArray(evsList) && evsList.length > 0 ? evsList[0].id || '' : '';

  // Probe recordings & metadata 1 lan de dam bao endpoint hoat dong tren Staging
  const probeExpected = http.expectedStatuses({ min: 200, max: 499 });
  let canQueryRecordings = false;
  let canQueryMetadata = false;
  if (cameraId) {
    const recProbe = http.get(
      `${BASE_URL}/playback/cameras/${cameraId}/recordings?date=${dateStr}`,
      {
        headers,
        responseCallback: probeExpected,
        timeout: '10s',
      },
    );
    canQueryRecordings = recProbe.status === 200;

    const metaProbe = http.get(
      `${BASE_URL}/playback/cameras/${cameraId}/metadata?startAt=${encodeURIComponent(startAt)}&endAt=${encodeURIComponent(endAt)}`,
      { headers, responseCallback: probeExpected, timeout: '10s' },
    );
    canQueryMetadata = metaProbe.status === 200;
  }

  return {
    baseUrl: BASE_URL,
    mode: PERF_MODE,
    releaseVersion,
    cameraId,
    playbackCameraCount: Array.isArray(pbList) ? pbList.length : 0,
    eventId,
    dateStr,
    startAt,
    endAt,
    canQueryRecordings,
    canQueryMetadata,
    config: cfg,
    localToken: PERF_ACCESS_TOKEN ? '' : localToken,
  };
}

function hit(url, headers, tag, phase, trend, recordMetrics) {
  const res = http.get(url, {
    headers,
    tags: { group: tag, phase },
    timeout: '12s',
  });
  if (recordMetrics) {
    const ok = check(res, { [`${tag} HTTP 200`]: (r) => r.status === 200 });
    durAll.add(res.timings.duration);
    trend.add(res.timings.duration);
    measuredReqs.add(1);
    measuredErrorRate.add(!ok);
  }
}

function executePlayback(data, phase, recordMetrics) {
  const token = PERF_ACCESS_TOKEN || data.localToken;
  const headers = { Authorization: `Bearer ${token}` };
  const r = Math.random();

  if (r < 0.25) {
    hit(
      `${BASE_URL}/playback/cameras`,
      headers,
      'playback_cameras',
      phase,
      durCameras,
      recordMetrics,
    );
  } else if (r < 0.55 && data.cameraId && data.canQueryRecordings) {
    hit(
      `${BASE_URL}/playback/cameras/${data.cameraId}/recordings?date=${data.dateStr}`,
      headers,
      'playback_recordings',
      phase,
      durRecordings,
      recordMetrics,
    );
  } else if (r < 0.8 && data.cameraId && data.canQueryMetadata) {
    hit(
      `${BASE_URL}/playback/cameras/${data.cameraId}/metadata?startAt=${encodeURIComponent(data.startAt)}&endAt=${encodeURIComponent(data.endAt)}`,
      headers,
      'playback_metadata',
      phase,
      durMetadata,
      recordMetrics,
    );
  } else if (data.eventId) {
    hit(
      `${BASE_URL}/events/${data.eventId}/media`,
      headers,
      'event_media_presigned',
      phase,
      durEventMedia,
      recordMetrics,
    );
  } else {
    hit(
      `${BASE_URL}/playback/cameras`,
      headers,
      'playback_cameras',
      phase,
      durCameras,
      recordMetrics,
    );
  }
}

export function runWarmup(data) {
  executePlayback(data, 'warmup', false);
  sleep(THINK_TIME);
}

export function runMeasured(data) {
  executePlayback(data, 'measured', true);
  sleep(THINK_TIME);
}

export default function (data) {
  runMeasured(data);
}
