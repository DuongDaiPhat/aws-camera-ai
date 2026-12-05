import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-WEB-001 — Load test cong Web Frontend Next.js SSR + Reverse Proxy + Public Auth/Health tren Staging.
 * Khong can Cognito token (test luong truy cap cong khai dau vao cua nguoi dung).
 *
 * Endpoints:
 * - GET <WEB_ORIGIN>/login       (Next.js SSR HTML)
 * - GET <API_BASE>/auth/config   (Cau hinh Cognito/OIDC)
 * - GET <API_BASE>/health        (Orchestrator health)
 */

const WEB_ORIGIN = (__ENV.WEB_ORIGIN || 'https://argusai-staging.duckdns.org').replace(/\/$/, '');
const API_BASE = (__ENV.BASE_URL || `${WEB_ORIGIN}/api/v1`).replace(/\/$/, '');
const PERF_MODE = (__ENV.PERF_MODE || 'staging').toLowerCase();
const THINK_TIME = Number(__ENV.THINK_TIME || 0.25);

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
    warmupSeconds: Number(__ENV.WARMUP_SECONDS || 10),
    warmupVUs: Number(__ENV.WARMUP_VUS || 5),
    rampUpSeconds: Number(__ENV.RAMP_UP_SECONDS || 20),
    holdSeconds: Number(__ENV.HOLD_SECONDS || 60),
    rampDownSeconds: Number(__ENV.RAMP_DOWN_SECONDS || 10),
    targetVUs: Number(__ENV.TARGET_VUS || 25),
    p95ThresholdMs: Number(__ENV.P95_THRESHOLD_MS || 500),
  },
};

const cfg = PRESETS[PERF_MODE] || PRESETS.staging;

const durAll = new Trend('web_entry_all_duration', true);
const durLoginSsr = new Trend('web_login_ssr_duration', true);
const durAuthConfig = new Trend('web_auth_config_duration', true);
const durHealth = new Trend('web_health_duration', true);
const measuredReqs = new Counter('web_entry_measured_reqs');
const measuredErrorRate = new Rate('web_entry_error_rate');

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
    measured_web: {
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
    web_entry_all_duration: [`p(95)<=${cfg.p95ThresholdMs}`],
    web_entry_error_rate: ['rate<=0.01'],
    http_req_failed: ['rate<=0.01'],
  },
};

export function setup() {
  const healthRes = http.get(`${API_BASE}/health`, { timeout: '10s' });
  if (healthRes.status !== 200) {
    throw new Error(`Health check that bai (${healthRes.status}) tai ${API_BASE}/health`);
  }
  const loginRes = http.get(`${WEB_ORIGIN}/login`, { timeout: '10s' });
  if (loginRes.status !== 200) {
    throw new Error(`Probe ${WEB_ORIGIN}/login that bai (HTTP ${loginRes.status})`);
  }
  return {
    webOrigin: WEB_ORIGIN,
    apiBase: API_BASE,
    mode: PERF_MODE,
    releaseVersion: healthRes.json('version') || 'unknown',
    config: cfg,
  };
}

function executeWeb(phase, recordMetrics) {
  const r = Math.random();
  if (r < 0.45) {
    const res = http.get(`${WEB_ORIGIN}/login`, {
      tags: { group: 'web_login_ssr', phase },
      timeout: '10s',
    });
    if (recordMetrics) {
      const ok = check(res, {
        'login SSR HTTP 200': (x) => x.status === 200,
        'login SSR returns HTML': (x) =>
          x.status === 200 && String(x.headers['Content-Type'] || '').includes('text/html'),
      });
      durAll.add(res.timings.duration);
      durLoginSsr.add(res.timings.duration);
      measuredReqs.add(1);
      measuredErrorRate.add(!ok);
    }
  } else if (r < 0.75) {
    const res = http.get(`${API_BASE}/auth/config`, {
      tags: { group: 'auth_config', phase },
      timeout: '10s',
    });
    if (recordMetrics) {
      const ok = check(res, {
        'auth/config HTTP 200': (x) => x.status === 200,
      });
      durAll.add(res.timings.duration);
      durAuthConfig.add(res.timings.duration);
      measuredReqs.add(1);
      measuredErrorRate.add(!ok);
    }
  } else {
    const res = http.get(`${API_BASE}/health`, {
      tags: { group: 'health', phase },
      timeout: '10s',
    });
    if (recordMetrics) {
      const ok = check(res, {
        'health HTTP 200': (x) => x.status === 200,
      });
      durAll.add(res.timings.duration);
      durHealth.add(res.timings.duration);
      measuredReqs.add(1);
      measuredErrorRate.add(!ok);
    }
  }
}

export function runWarmup() {
  executeWeb('warmup', false);
  sleep(THINK_TIME);
}

export function runMeasured() {
  executeWeb('measured', true);
  sleep(THINK_TIME);
}

export default function () {
  runMeasured();
}
