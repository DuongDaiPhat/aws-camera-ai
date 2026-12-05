import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-DASH-001 — Tai hon hop TOAN BO API doc cua Caregiver tren AWS Staging (read-only).
 *
 * Bao phu 21 endpoint that (tu dong probe trong setup de chi goi route hop le voi role hien tai):
 * - Auth & Account      : /auth/me, /account, /account/alert-delivery/email, /account/alert-delivery/phone
 * - Cameras & Zones     : /cameras, /cameras/:id, /cameras/:id/runtime-status, /cameras/:id/zones,
 *                         /cameras/:id/source, /cameras/:id/debug-stream
 * - Events & S3 Media   : /events?pageSize=20, /events?pageSize=50, /events/stats?windowHours=24,
 *                         /events/:id, /events/:id/media, /events/:id/notifications
 * - Household & Wellness: /household, /household/ai-modules, /household/escalation-rules,
 *                         /household/telegram/group, /escalation-rules, /known-faces,
 *                         /wellness-schedules, /wellness-checks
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
    p95ThresholdMs: Number(__ENV.P95_THRESHOLD_MS || 1200),
  },
  staging: {
    warmupSeconds: Number(__ENV.WARMUP_SECONDS || 15),
    warmupVUs: Number(__ENV.WARMUP_VUS || 4),
    rampUpSeconds: Number(__ENV.RAMP_UP_SECONDS || 20),
    holdSeconds: Number(__ENV.HOLD_SECONDS || 90),
    rampDownSeconds: Number(__ENV.RAMP_DOWN_SECONDS || 10),
    targetVUs: Number(__ENV.TARGET_VUS || 20),
    p95ThresholdMs: Number(__ENV.P95_THRESHOLD_MS || 600),
  },
};

const cfg = PRESETS[PERF_MODE] || PRESETS.staging;

const durAll = new Trend('dash_all_duration', true);
const durAuth = new Trend('dash_auth_account_duration', true);
const durCameras = new Trend('dash_cameras_zones_duration', true);
const durEvents = new Trend('dash_events_duration', true);
const durMedia = new Trend('dash_event_media_duration', true);
const durHousehold = new Trend('dash_household_settings_duration', true);
const measuredReqs = new Counter('dash_measured_reqs');
const measuredErrorRate = new Rate('dash_error_rate');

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
    measured_mix: {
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
    dash_all_duration: [`p(95)<=${cfg.p95ThresholdMs}`],
    dash_error_rate: ['rate<=0.01'],
    http_req_failed: ['rate<=0.01'],
  },
};

const probeExpected = http.expectedStatuses({ min: 200, max: 499 });

function probeOk(url, headers) {
  const res = http.get(url, { headers, responseCallback: probeExpected, timeout: '10s' });
  return res.status === 200;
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

  const meRes = http.get(`${BASE_URL}/auth/me`, { headers, timeout: '10s' });
  if (meRes.status !== 200) {
    throw new Error(`Probe /auth/me that bai (HTTP ${meRes.status}): ${meRes.body || ''}`);
  }
  const role = meRes.json('role') || 'UNKNOWN';

  const camsRes = http.get(`${BASE_URL}/cameras`, { headers, timeout: '10s' });
  const camsList = camsRes.status === 200 ? camsRes.json('data') : [];
  const cameraId = Array.isArray(camsList) && camsList.length > 0 ? camsList[0].id || '' : '';

  const evsRes = http.get(`${BASE_URL}/events?pageSize=10`, { headers, timeout: '10s' });
  const evsList = evsRes.status === 200 ? evsRes.json('data') : [];
  const eventId = Array.isArray(evsList) && evsList.length > 0 ? evsList[0].id || '' : '';

  const candidates = [
    { path: '/auth/me', tag: 'auth_me', bucket: 'auth', weight: 6 },
    { path: '/account', tag: 'account', bucket: 'auth', weight: 4 },
    { path: '/account/alert-delivery/email', tag: 'alert_email', bucket: 'auth', weight: 3 },
    { path: '/account/alert-delivery/phone', tag: 'alert_phone', bucket: 'auth', weight: 3 },
    { path: '/cameras', tag: 'cameras_list', bucket: 'cameras', weight: 8 },
    { path: '/events?pageSize=20', tag: 'events_list_20', bucket: 'events', weight: 10 },
    { path: '/events?pageSize=50', tag: 'events_list_50', bucket: 'events', weight: 6 },
    { path: '/events/stats?windowHours=24', tag: 'events_stats', bucket: 'events', weight: 8 },
    { path: '/household', tag: 'household', bucket: 'household', weight: 4 },
    { path: '/household/ai-modules', tag: 'household_ai_modules', bucket: 'household', weight: 4 },
    {
      path: '/household/escalation-rules',
      tag: 'household_escalation',
      bucket: 'household',
      weight: 3,
    },
    { path: '/household/telegram/group', tag: 'telegram_group', bucket: 'household', weight: 3 },
    { path: '/escalation-rules', tag: 'escalation_rules', bucket: 'household', weight: 3 },
    { path: '/known-faces', tag: 'known_faces', bucket: 'household', weight: 4 },
    { path: '/wellness-schedules', tag: 'wellness_schedules', bucket: 'household', weight: 4 },
    { path: '/wellness-checks', tag: 'wellness_checks', bucket: 'household', weight: 4 },
  ];

  if (cameraId) {
    candidates.push(
      { path: `/cameras/${cameraId}`, tag: 'camera_detail', bucket: 'cameras', weight: 5 },
      {
        path: `/cameras/${cameraId}/runtime-status`,
        tag: 'camera_runtime',
        bucket: 'cameras',
        weight: 6,
      },
      { path: `/cameras/${cameraId}/zones`, tag: 'camera_zones', bucket: 'cameras', weight: 5 },
      { path: `/cameras/${cameraId}/source`, tag: 'camera_source', bucket: 'cameras', weight: 4 },
      {
        path: `/cameras/${cameraId}/debug-stream`,
        tag: 'camera_debug_stream',
        bucket: 'cameras',
        weight: 4,
      },
    );
  }

  if (eventId) {
    candidates.push(
      { path: `/events/${eventId}`, tag: 'event_detail', bucket: 'events', weight: 6 },
      { path: `/events/${eventId}/media`, tag: 'event_media', bucket: 'media', weight: 6 },
      {
        path: `/events/${eventId}/notifications`,
        tag: 'event_notifications',
        bucket: 'events',
        weight: 4,
      },
    );
  }

  const activeRoutes = [];
  const skippedRoutes = [];
  let totalWeight = 0;
  for (const item of candidates) {
    if (probeOk(`${BASE_URL}${item.path}`, headers)) {
      totalWeight += item.weight;
      activeRoutes.push({ ...item, cumWeight: totalWeight });
    } else {
      skippedRoutes.push(item.tag);
    }
  }

  if (activeRoutes.length === 0) {
    throw new Error('Khong co endpoint nao tra HTTP 200 trong setup()');
  }

  return {
    baseUrl: BASE_URL,
    mode: PERF_MODE,
    releaseVersion,
    role,
    cameraCount: Array.isArray(camsList) ? camsList.length : 0,
    totalEventsInDb: evsRes.status === 200 ? (evsRes.json('meta.total') ?? null) : null,
    activeRouteCount: activeRoutes.length,
    activeRouteTags: activeRoutes.map((x) => x.tag),
    skippedRoutes,
    activeRoutes,
    totalWeight,
    config: cfg,
    localToken: PERF_ACCESS_TOKEN ? '' : localToken,
  };
}

function trendFor(bucket) {
  switch (bucket) {
    case 'auth':
      return durAuth;
    case 'cameras':
      return durCameras;
    case 'events':
      return durEvents;
    case 'media':
      return durMedia;
    default:
      return durHousehold;
  }
}

function executeMix(data, phase, recordMetrics) {
  const token = PERF_ACCESS_TOKEN || data.localToken;
  const headers = { Authorization: `Bearer ${token}` };
  const roll = Math.random() * data.totalWeight;
  let selected = data.activeRoutes[data.activeRoutes.length - 1];
  for (let i = 0; i < data.activeRoutes.length; i++) {
    if (roll <= data.activeRoutes[i].cumWeight) {
      selected = data.activeRoutes[i];
      break;
    }
  }

  const res = http.get(`${BASE_URL}${selected.path}`, {
    headers,
    tags: { group: selected.tag, bucket: selected.bucket, phase },
    timeout: '10s',
  });

  if (recordMetrics) {
    const ok = check(res, {
      [`${selected.tag} HTTP 200`]: (r) => r.status === 200,
    });
    durAll.add(res.timings.duration);
    trendFor(selected.bucket).add(res.timings.duration);
    measuredReqs.add(1);
    measuredErrorRate.add(!ok);
  }
}

export function runWarmup(data) {
  executeMix(data, 'warmup', false);
  sleep(THINK_TIME);
}

export function runMeasured(data) {
  executeMix(data, 'measured', true);
  sleep(THINK_TIME);
}

export default function (data) {
  runMeasured(data);
}
