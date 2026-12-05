import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-AUTH-001 — Load test tang Auth Guard (Cognito JWT), RBAC va Validation BVA duoi tai.
 *
 * Kiem chung he thong phan hoi nhanh va KHONG ro ri HTTP 500 khi dong thoi nhan ca request hop le va bat hop le:
 * - 40% Token hop le  -> GET /auth/me              (ky vong 200)
 * - 25% Thieu token   -> GET /events               (ky vong 401)
 * - 15% Token sai     -> GET /events (bad bearer)  (ky vong 401)
 * - 10% BVA pageSize  -> GET /events?pageSize=101  (ky vong 400)
 * - 10% Sai quyen RBAC-> GET /admin/overview       (ky vong 403 voi CAREGIVER; neu ADMIN thi 200)
 */

const BASE_URL = (__ENV.BASE_URL || 'https://argusai-staging.duckdns.org/api/v1').replace(
  /\/$/,
  '',
);
const PERF_MODE = (__ENV.PERF_MODE || 'staging').toLowerCase();
const PERF_ACCESS_TOKEN = __ENV.PERF_ACCESS_TOKEN || '';
const PERF_EMAIL = __ENV.PERF_EMAIL || 'admin@camerai.local';
const PERF_PASSWORD = __ENV.PERF_PASSWORD || 'Admin@12345';
const THINK_TIME = Number(__ENV.THINK_TIME || 0.25);

const PRESETS = {
  smoke: {
    warmupSeconds: 5,
    warmupVUs: 1,
    rampUpSeconds: 5,
    holdSeconds: 15,
    rampDownSeconds: 5,
    targetVUs: 2,
    p95ThresholdMs: 1000,
  },
  staging: {
    warmupSeconds: 10,
    warmupVUs: 3,
    rampUpSeconds: 15,
    holdSeconds: 45,
    rampDownSeconds: 10,
    targetVUs: Number(__ENV.TARGET_VUS || 15),
    p95ThresholdMs: Number(__ENV.P95_THRESHOLD_MS || 500),
  },
};

const cfg = PRESETS[PERF_MODE] || PRESETS.staging;

const guardDuration = new Trend('auth_guard_duration', true);
const guardReqs = new Counter('auth_guard_reqs');
const guardCheckErrorRate = new Rate('auth_guard_error_rate');
const server5xxCount = new Counter('auth_guard_5xx');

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
    measured_guard: {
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
    auth_guard_duration: [`p(95)<=${cfg.p95ThresholdMs}`],
    auth_guard_error_rate: ['rate<=0.01'],
    auth_guard_5xx: ['count==0'],
  },
};

const expectedAllGuardStatuses = http.expectedStatuses(200, 400, 401, 403);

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
    throw new Error(`Probe /auth/me that bai (HTTP ${meRes.status})`);
  }
  const role = meRes.json('role') || 'UNKNOWN';

  return {
    baseUrl: BASE_URL,
    mode: PERF_MODE,
    releaseVersion,
    role,
    expectedAdminStatus: role === 'ADMIN' ? 200 : 403,
    config: cfg,
    localToken: PERF_ACCESS_TOKEN ? '' : localToken,
  };
}

function executeGuard(data, phase, recordMetrics) {
  const token = PERF_ACCESS_TOKEN || data.localToken;
  const authHeaders = { Authorization: `Bearer ${token}` };
  const roll = Math.random();

  let res;
  let expectedStatus = 200;
  let label = 'valid_auth_me';

  if (roll < 0.4) {
    res = http.get(`${BASE_URL}/auth/me`, {
      headers: authHeaders,
      responseCallback: expectedAllGuardStatuses,
      tags: { group: 'valid_auth_me', phase },
      timeout: '10s',
    });
    expectedStatus = 200;
    label = 'valid_auth_me_200';
  } else if (roll < 0.65) {
    res = http.get(`${BASE_URL}/events?pageSize=20`, {
      responseCallback: expectedAllGuardStatuses,
      tags: { group: 'missing_token_401', phase },
      timeout: '10s',
    });
    expectedStatus = 401;
    label = 'missing_token_401';
  } else if (roll < 0.8) {
    res = http.get(`${BASE_URL}/events?pageSize=20`, {
      headers: { Authorization: 'Bearer invalid.jwt.token' },
      responseCallback: expectedAllGuardStatuses,
      tags: { group: 'invalid_token_401', phase },
      timeout: '10s',
    });
    expectedStatus = 401;
    label = 'invalid_token_401';
  } else if (roll < 0.9) {
    res = http.get(`${BASE_URL}/events?pageSize=101`, {
      headers: authHeaders,
      responseCallback: expectedAllGuardStatuses,
      tags: { group: 'bva_pagesize_101_400', phase },
      timeout: '10s',
    });
    expectedStatus = 400;
    label = 'bva_pagesize_101_400';
  } else {
    res = http.get(`${BASE_URL}/admin/overview`, {
      headers: authHeaders,
      responseCallback: expectedAllGuardStatuses,
      tags: { group: 'rbac_admin_guard', phase },
      timeout: '10s',
    });
    expectedStatus = data.expectedAdminStatus;
    label = `rbac_admin_${expectedStatus}`;
  }

  if (recordMetrics) {
    if (res.status >= 500) server5xxCount.add(1);
    const ok = check(res, {
      [`${label} exact status`]: (r) => r.status === expectedStatus,
    });
    guardDuration.add(res.timings.duration);
    guardReqs.add(1);
    guardCheckErrorRate.add(!ok);
  }
}

export function runWarmup(data) {
  executeGuard(data, 'warmup', false);
  sleep(THINK_TIME);
}

export function runMeasured(data) {
  executeGuard(data, 'measured', true);
  sleep(THINK_TIME);
}

export default function (data) {
  runMeasured(data);
}
