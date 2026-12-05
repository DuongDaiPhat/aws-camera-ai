import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-API-001 — Load test API danh sach su kien (GET /api/v1/events).
 *
 * Ho tro ca 2 moi truong:
 * - Staging AWS (Cognito): truyen BASE_URL=https://argusai-staging.duckdns.org/api/v1 va PERF_ACCESS_TOKEN
 * - Local Docker (JWT): de trong PERF_ACCESS_TOKEN, script tu dang nhap bang PERF_EMAIL / PERF_PASSWORD
 *
 * Che do chay (PERF_MODE):
 * - smoke   : 5s warm-up + 25s load (2 VUs)   — kiem tra nhanh ket noi & token
 * - demo    : 5s warm-up + 30s load (10 VUs)  — demo tai cho 3 phut truoc giang vien
 * - staging : 15s warm-up + 30s ramp-up + HOLD_SECONDS (mac dinh 120s, tuy chinh 600s) + 10s ramp-down
 */

const BASE_URL = (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const PERF_MODE = (__ENV.PERF_MODE || 'staging').toLowerCase();
const PERF_ACCESS_TOKEN = __ENV.PERF_ACCESS_TOKEN || '';
const PERF_EMAIL = __ENV.PERF_EMAIL || 'admin@camerai.local';
const PERF_PASSWORD = __ENV.PERF_PASSWORD || 'Admin@12345';
const PAGE_SIZE = Number(__ENV.PAGE_SIZE || 20);
const THINK_TIME = Number(__ENV.THINK_TIME || (PERF_MODE === 'staging' ? 0.25 : 0.1));

const PRESETS = {
  smoke: {
    warmupSeconds: 5,
    warmupVUs: 1,
    rampUpSeconds: 5,
    holdSeconds: Number(__ENV.HOLD_SECONDS || 15),
    rampDownSeconds: 5,
    targetVUs: Number(__ENV.TARGET_VUS || 2),
    p95ThresholdMs: Number(__ENV.P95_THRESHOLD_MS || 1000),
  },
  demo: {
    warmupSeconds: 5,
    warmupVUs: 2,
    rampUpSeconds: 5,
    holdSeconds: Number(__ENV.HOLD_SECONDS || 20),
    rampDownSeconds: 5,
    targetVUs: Number(__ENV.TARGET_VUS || 10),
    p95ThresholdMs: Number(__ENV.P95_THRESHOLD_MS || 1000),
  },
  staging: {
    warmupSeconds: Number(__ENV.WARMUP_SECONDS || 15),
    warmupVUs: Number(__ENV.WARMUP_VUS || 5),
    rampUpSeconds: Number(__ENV.RAMP_UP_SECONDS || 30),
    holdSeconds: Number(__ENV.HOLD_SECONDS || 120),
    rampDownSeconds: Number(__ENV.RAMP_DOWN_SECONDS || 10),
    targetVUs: Number(__ENV.TARGET_VUS || 20),
    p95ThresholdMs: Number(__ENV.P95_THRESHOLD_MS || 500),
  },
};

const cfg = PRESETS[PERF_MODE] || PRESETS.staging;

const measuredDuration = new Trend('events_api_p95_duration', true);
const measuredRequests = new Counter('events_api_measured_reqs');
const measuredErrorRate = new Rate('events_api_error_rate');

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
    measured_load: {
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
    events_api_p95_duration: [`p(95)<=${cfg.p95ThresholdMs}`],
    events_api_error_rate: ['rate<=0.01'],
    http_req_failed: ['rate<=0.01'],
  },
};

export function setup() {
  const healthRes = http.get(`${BASE_URL}/health`, { timeout: '10s' });
  if (healthRes.status !== 200) {
    throw new Error(`Health check that bai (${healthRes.status}) tai ${BASE_URL}/health`);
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
        `Dang nhap that bai (${loginRes.status}). Neu test Staging (Cognito), hay truyen $env:PERF_ACCESS_TOKEN.`,
      );
    }
    localToken = loginRes.json('accessToken') || '';
    if (!localToken) {
      throw new Error('Khong tim thay accessToken tu /auth/login');
    }
  }

  const activeToken = PERF_ACCESS_TOKEN || localToken;
  const probeRes = http.get(`${BASE_URL}/events?pageSize=${PAGE_SIZE}`, {
    headers: { Authorization: `Bearer ${activeToken}` },
    timeout: '10s',
  });

  if (probeRes.status === 401 || probeRes.status === 403) {
    throw new Error(
      `Token khong hop le hoac da het han (HTTP ${probeRes.status}): ${probeRes.body || 'no body'}. Hay dang xuat & dang nhap lai tren Staging roi copy token moi.`,
    );
  }
  if (probeRes.status !== 200) {
    throw new Error(`Probe GET /events that bai (HTTP ${probeRes.status}): ${probeRes.body}`);
  }

  const totalEventsInDb = probeRes.json('meta.total');

  // KHONG luu Cognito token vao setup_data de tranh lo token trong --summary-export JSON.
  return {
    baseUrl: BASE_URL,
    mode: PERF_MODE,
    releaseVersion,
    pageSize: PAGE_SIZE,
    totalEventsInDb: typeof totalEventsInDb === 'number' ? totalEventsInDb : null,
    config: cfg,
    localToken: PERF_ACCESS_TOKEN ? '' : localToken,
  };
}

function callEventsApi(data, phase) {
  const token = PERF_ACCESS_TOKEN || data.localToken;
  return http.get(`${BASE_URL}/events?pageSize=${PAGE_SIZE}`, {
    headers: { Authorization: `Bearer ${token}` },
    tags: { endpoint: 'events_list', phase },
    timeout: '10s',
  });
}

export function runWarmup(data) {
  callEventsApi(data, 'warmup');
  sleep(THINK_TIME);
}

export function runMeasured(data) {
  const res = callEventsApi(data, 'measured');
  const ok = check(res, {
    'HTTP 200': (r) => r.status === 200,
    'has events array': (r) => r.status === 200 && Array.isArray(r.json('data')),
  });
  measuredDuration.add(res.timings.duration);
  measuredRequests.add(1);
  measuredErrorRate.add(!ok);
  sleep(THINK_TIME);
}

export default function (data) {
  runMeasured(data);
}
