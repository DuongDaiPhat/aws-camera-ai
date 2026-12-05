import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-INTERNAL-001 — Load test cac endpoint noi bo (X-Internal-Token) & do latency Intra-VPC tren argusai-staging (t3.small).
 *
 * Endpoints:
 * - GET /api/v1/health                (Intra-VPC baseline khong qua WAN)
 * - GET /api/v1/auth/config           (Intra-VPC baseline)
 * - GET /api/v1/internal/smoke        (Kiem tra sau PostgreSQL + Cognito + S3 + SQS)
 * - GET /api/v1/internal/fire/health  (Kiem tra Orchestrator -> Edge AI Fire health)
 *
 * Khong bao gio luu INTERNAL_SERVICE_TOKEN vao setup_data de tranh lo secret trong --summary-export JSON.
 */

const BASE_URL = (__ENV.BASE_URL || 'http://127.0.0.1:3001/api/v1').replace(/\/$/, '');
const INTERNAL_TOKEN = __ENV.INTERNAL_SERVICE_TOKEN || '';
const HOLD_SECONDS = Number(__ENV.HOLD_SECONDS || 45);
const TARGET_VUS = Number(__ENV.TARGET_VUS || 15);
const THINK_TIME = Number(__ENV.THINK_TIME || 0.25);

const durAll = new Trend('internal_all_duration', true);
const durHealth = new Trend('internal_vpc_health_duration', true);
const durAuthConfig = new Trend('internal_vpc_auth_config_duration', true);
const durSmoke = new Trend('internal_deep_smoke_duration', true);
const durFireHealth = new Trend('internal_fire_health_duration', true);
const measuredReqs = new Counter('internal_measured_reqs');
const errorRate = new Rate('internal_error_rate');

export const options = {
  scenarios: {
    warmup: {
      executor: 'constant-vus',
      exec: 'runWarmup',
      vus: 3,
      duration: '10s',
      startTime: '0s',
      tags: { phase: 'warmup' },
    },
    measured_internal: {
      executor: 'ramping-vus',
      exec: 'runMeasured',
      startVUs: 0,
      startTime: '10s',
      stages: [
        { duration: '10s', target: TARGET_VUS },
        { duration: `${HOLD_SECONDS}s`, target: TARGET_VUS },
        { duration: '5s', target: 0 },
      ],
      gracefulRampDown: '10s',
      tags: { phase: 'measured' },
    },
  },
  thresholds: {
    internal_all_duration: ['p(95)<=500'],
    internal_vpc_health_duration: ['p(95)<=50'],
    internal_error_rate: ['rate<=0.01'],
    http_req_failed: ['rate<=0.01'],
  },
};

const probeExpected = http.expectedStatuses({ min: 200, max: 599 });

export function setup() {
  const health = http.get(`${BASE_URL}/health`, { timeout: '5s' });
  if (health.status !== 200) {
    throw new Error(`Orchestrator /health that bai (${health.status})`);
  }
  const headers = INTERNAL_TOKEN ? { 'X-Internal-Token': INTERNAL_TOKEN } : {};
  const smokeProbe = http.get(`${BASE_URL}/internal/smoke`, {
    headers,
    responseCallback: probeExpected,
    timeout: '10s',
  });
  const fireProbe = http.get(`${BASE_URL}/internal/fire/health`, {
    headers,
    responseCallback: probeExpected,
    timeout: '10s',
  });

  return {
    baseUrl: BASE_URL,
    releaseVersion: health.json('version') || 'unknown',
    smokeAvailable: smokeProbe.status === 200,
    smokeProbeStatus: smokeProbe.status,
    fireHealthAvailable: fireProbe.status === 200,
    fireProbeStatus: fireProbe.status,
    config: { targetVUs: TARGET_VUS, holdSeconds: HOLD_SECONDS },
  };
}

function executeMix(data, phase, recordMetrics) {
  const headers = INTERNAL_TOKEN ? { 'X-Internal-Token': INTERNAL_TOKEN } : {};
  const r = Math.random();
  let res;
  let tag;
  let trend;

  if (r < 0.35) {
    res = http.get(`${BASE_URL}/health`, { tags: { group: 'vpc_health', phase }, timeout: '5s' });
    tag = 'vpc_health';
    trend = durHealth;
  } else if (r < 0.6) {
    res = http.get(`${BASE_URL}/auth/config`, {
      tags: { group: 'vpc_auth_config', phase },
      timeout: '5s',
    });
    tag = 'vpc_auth_config';
    trend = durAuthConfig;
  } else if (r < 0.8 && data.smokeAvailable) {
    res = http.get(`${BASE_URL}/internal/smoke`, {
      headers,
      tags: { group: 'internal_smoke', phase },
      timeout: '10s',
    });
    tag = 'internal_smoke';
    trend = durSmoke;
  } else if (data.fireHealthAvailable) {
    res = http.get(`${BASE_URL}/internal/fire/health`, {
      headers,
      tags: { group: 'internal_fire_health', phase },
      timeout: '10s',
    });
    tag = 'internal_fire_health';
    trend = durFireHealth;
  } else {
    res = http.get(`${BASE_URL}/health`, { tags: { group: 'vpc_health', phase }, timeout: '5s' });
    tag = 'vpc_health';
    trend = durHealth;
  }

  if (recordMetrics) {
    const ok = check(res, { [`${tag} HTTP 200`]: (x) => x.status === 200 });
    durAll.add(res.timings.duration);
    trend.add(res.timings.duration);
    measuredReqs.add(1);
    errorRate.add(!ok);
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
