import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-API-002 — Stress test tim diem bao hoa / nguong gay cua GET /api/v1/events tren Staging.
 *
 * Profile mac dinh (mode=staging):
 *   10s warm-up (5 VUs) -> 20 VUs (30s) -> 40 VUs (30s) -> 60 VUs (30s) -> 80 VUs (30s) -> 15s ramp-down
 * Muc tieu: quan sat do tre tang theo bac tai va phat hien moc VU/RPS bat dau xuat hien 429/5xx hoac p95 > 1000ms.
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
const THINK_TIME = Number(__ENV.THINK_TIME || 0.2);
const MAX_VUS = Number(__ENV.MAX_VUS || 80);

const stressDuration = new Trend('stress_events_duration', true);
const stressRequests = new Counter('stress_events_reqs');
const stressErrorRate = new Rate('stress_events_error_rate');
const status429Count = new Counter('stress_http_429');
const status5xxCount = new Counter('stress_http_5xx');

const stages =
  PERF_MODE === 'smoke'
    ? [
        { duration: '5s', target: 4 },
        { duration: '10s', target: 6 },
        { duration: '5s', target: 0 },
      ]
    : [
        { duration: '10s', target: Math.round(MAX_VUS * 0.25) },
        { duration: '30s', target: Math.round(MAX_VUS * 0.25) },
        { duration: '10s', target: Math.round(MAX_VUS * 0.5) },
        { duration: '30s', target: Math.round(MAX_VUS * 0.5) },
        { duration: '10s', target: Math.round(MAX_VUS * 0.75) },
        { duration: '30s', target: Math.round(MAX_VUS * 0.75) },
        { duration: '10s', target: MAX_VUS },
        { duration: '30s', target: MAX_VUS },
        { duration: '15s', target: 0 },
      ];

export const options = {
  scenarios: {
    warmup: {
      executor: 'constant-vus',
      exec: 'runWarmup',
      vus: PERF_MODE === 'smoke' ? 1 : 5,
      duration: PERF_MODE === 'smoke' ? '5s' : '10s',
      startTime: '0s',
      tags: { phase: 'warmup' },
    },
    stress_ramp: {
      executor: 'ramping-vus',
      exec: 'runStress',
      startVUs: 0,
      startTime: PERF_MODE === 'smoke' ? '5s' : '10s',
      stages,
      gracefulRampDown: '10s',
      tags: { phase: 'stress' },
    },
  },
  thresholds: {
    stress_events_duration: ['p(95)<=1500'],
    stress_events_error_rate: ['rate<=0.05'],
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
        `Dang nhap that bai (${loginRes.status}). Can PERF_ACCESS_TOKEN cho Staging.`,
      );
    }
    localToken = loginRes.json('accessToken') || '';
  }

  const activeToken = PERF_ACCESS_TOKEN || localToken;
  const probeRes = http.get(`${BASE_URL}/events?pageSize=${PAGE_SIZE}`, {
    headers: { Authorization: `Bearer ${activeToken}` },
    timeout: '10s',
  });
  if (probeRes.status !== 200) {
    throw new Error(`Probe /events that bai (HTTP ${probeRes.status}): ${probeRes.body || ''}`);
  }

  return {
    baseUrl: BASE_URL,
    mode: PERF_MODE,
    maxVUs: PERF_MODE === 'smoke' ? 6 : MAX_VUS,
    releaseVersion,
    totalEventsInDb: probeRes.json('meta.total') ?? null,
    localToken: PERF_ACCESS_TOKEN ? '' : localToken,
  };
}

export function runWarmup(data) {
  const token = PERF_ACCESS_TOKEN || data.localToken;
  http.get(`${BASE_URL}/events?pageSize=${PAGE_SIZE}`, {
    headers: { Authorization: `Bearer ${token}` },
    tags: { endpoint: 'events_stress', phase: 'warmup' },
    timeout: '10s',
  });
  sleep(THINK_TIME);
}

export function runStress(data) {
  const token = PERF_ACCESS_TOKEN || data.localToken;
  const res = http.get(`${BASE_URL}/events?pageSize=${PAGE_SIZE}`, {
    headers: { Authorization: `Bearer ${token}` },
    tags: { endpoint: 'events_stress', phase: 'stress' },
    timeout: '15s',
  });
  if (res.status === 429) status429Count.add(1);
  if (res.status >= 500) status5xxCount.add(1);
  const ok = check(res, {
    'HTTP 200': (r) => r.status === 200,
    'has events array': (r) => r.status === 200 && Array.isArray(r.json('data')),
  });
  stressDuration.add(res.timings.duration);
  stressRequests.add(1);
  stressErrorRate.add(!ok);
  sleep(THINK_TIME);
}

export default function (data) {
  runStress(data);
}
