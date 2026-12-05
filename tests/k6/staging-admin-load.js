import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';

/**
 * PERF-ADMIN-001 — Load test toan bo 7 API doc danh rieng cho role ADMIN tren AWS Staging (read-only).
 *
 * Endpoints:
 * - GET /api/v1/admin/overview
 * - GET /api/v1/admin/households
 * - GET /api/v1/admin/services
 * - GET /api/v1/admin/resources
 * - GET /api/v1/admin/audit-logs
 * - GET /api/v1/admin/settings
 * - GET /api/v1/users?page=1&pageSize=20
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
    warmupSeconds: Number(__ENV.WARMUP_SECONDS || 10),
    warmupVUs: Number(__ENV.WARMUP_VUS || 3),
    rampUpSeconds: Number(__ENV.RAMP_UP_SECONDS || 15),
    holdSeconds: Number(__ENV.HOLD_SECONDS || 60),
    rampDownSeconds: Number(__ENV.RAMP_DOWN_SECONDS || 10),
    targetVUs: Number(__ENV.TARGET_VUS || 15),
    p95ThresholdMs: Number(__ENV.P95_THRESHOLD_MS || 600),
  },
};

const cfg = PRESETS[PERF_MODE] || PRESETS.staging;

const durAll = new Trend('admin_all_duration', true);
const durOverview = new Trend('admin_overview_duration', true);
const durHouseholds = new Trend('admin_households_duration', true);
const durServices = new Trend('admin_services_duration', true);
const durResources = new Trend('admin_resources_duration', true);
const durAuditLogs = new Trend('admin_audit_logs_duration', true);
const durSettings = new Trend('admin_settings_duration', true);
const durUsers = new Trend('admin_users_duration', true);
const measuredReqs = new Counter('admin_measured_reqs');
const measuredErrorRate = new Rate('admin_error_rate');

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
    measured_admin: {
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
    admin_all_duration: [`p(95)<=${cfg.p95ThresholdMs}`],
    admin_error_rate: ['rate<=0.01'],
    http_req_failed: ['rate<=0.01'],
  },
};

const ROUTES = [
  { path: '/admin/overview', tag: 'admin_overview', weight: 20 },
  { path: '/admin/households', tag: 'admin_households', weight: 15 },
  { path: '/admin/services', tag: 'admin_services', weight: 15 },
  { path: '/admin/resources', tag: 'admin_resources', weight: 12 },
  { path: '/admin/audit-logs', tag: 'admin_audit_logs', weight: 15 },
  { path: '/admin/settings', tag: 'admin_settings', weight: 10 },
  { path: '/users?page=1&pageSize=20', tag: 'admin_users', weight: 13 },
];

const probeExpected = http.expectedStatuses({ min: 200, max: 499 });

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
  if (role !== 'ADMIN') {
    throw new Error(
      `Tai khoan hien tai co role=${role} (khong phai ADMIN). Hay dang xuat & dang nhap bang tai khoan ADMIN tren Staging roi copy token moi!`,
    );
  }

  const activeRoutes = [];
  const skippedRoutes = [];
  let totalWeight = 0;
  for (const r of ROUTES) {
    const p = http.get(`${BASE_URL}${r.path}`, {
      headers,
      responseCallback: probeExpected,
      timeout: '10s',
    });
    if (p.status === 200) {
      totalWeight += r.weight;
      activeRoutes.push({ ...r, cumWeight: totalWeight });
    } else {
      skippedRoutes.push(`${r.tag}(${p.status})`);
    }
  }

  if (activeRoutes.length === 0) {
    throw new Error('Khong co endpoint ADMIN nao tra HTTP 200.');
  }

  return {
    baseUrl: BASE_URL,
    mode: PERF_MODE,
    releaseVersion,
    role,
    activeRouteCount: activeRoutes.length,
    activeRouteTags: activeRoutes.map((x) => x.tag),
    skippedRoutes,
    activeRoutes,
    totalWeight,
    config: cfg,
    localToken: PERF_ACCESS_TOKEN ? '' : localToken,
  };
}

function trendFor(tag) {
  switch (tag) {
    case 'admin_overview':
      return durOverview;
    case 'admin_households':
      return durHouseholds;
    case 'admin_services':
      return durServices;
    case 'admin_resources':
      return durResources;
    case 'admin_audit_logs':
      return durAuditLogs;
    case 'admin_settings':
      return durSettings;
    default:
      return durUsers;
  }
}

function executeAdmin(data, phase, recordMetrics) {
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
    tags: { group: selected.tag, phase },
    timeout: '12s',
  });

  if (recordMetrics) {
    const ok = check(res, {
      [`${selected.tag} HTTP 200`]: (r) => r.status === 200,
    });
    durAll.add(res.timings.duration);
    trendFor(selected.tag).add(res.timings.duration);
    measuredReqs.add(1);
    measuredErrorRate.add(!ok);
  }
}

export function runWarmup(data) {
  executeAdmin(data, 'warmup', false);
  sleep(THINK_TIME);
}

export function runMeasured(data) {
  executeAdmin(data, 'measured', true);
  sleep(THINK_TIME);
}

export default function (data) {
  runMeasured(data);
}
