import http from 'k6/http';
import { check, sleep } from 'k6';
import { setupAuth, authHeaders, getBaseUrl, getMode } from './lib/auth.js';
import {
  buildRestReadThresholds,
  buildLoadStages,
  buildWarmupAndMeasuredScenarios,
} from './lib/thresholds.js';
import { createSummaryHandler } from './lib/summary.js';

const mode = __ENV.K6_MODE ? getMode() : 'smoke';
const baseUrl = getBaseUrl();
const local = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/api\/v1$/.test(baseUrl);
if (!['smoke', 'demo', 'staging', 'soak', 'stress'].includes(mode)) {
  throw new Error('K6_MODE must be smoke, demo, staging, soak or stress.');
}
if (mode === 'stress' && !local) throw new Error('Stress requires a loopback Local target.');
const warmupSeconds = mode === 'smoke' ? 5 : 15;
const stageSets = {
  staging: [
    { duration: '15s', target: 5 },
    { duration: '45s', target: 5 },
    { duration: '30s', target: 15 },
    { duration: '60s', target: 15 },
    { duration: '30s', target: 25 },
    { duration: '120s', target: 25 },
    { duration: '15s', target: 0 },
  ],
  soak: [
    { duration: '30s', target: 10 },
    { duration: '10m', target: 10 },
    { duration: '15s', target: 0 },
  ],
  stress: [
    { duration: '15s', target: 5 },
    { duration: '20s', target: 5 },
    { duration: '15s', target: 15 },
    { duration: '20s', target: 15 },
    { duration: '15s', target: 25 },
    { duration: '30s', target: 25 },
    { duration: '10s', target: 0 },
  ],
};
const stages = stageSets[mode] || buildLoadStages(mode);
const endpoints = [
  { name: 'auth_me', path: '/auth/me', role: 'caregiver' },
  { name: 'household_ai_modules', path: '/household/ai-modules', role: 'caregiver' },
  { name: 'admin_overview', path: '/admin/overview', role: 'admin' },
];
const defaults = buildRestReadThresholds();
if (
  !(Number(__ENV.P95_THRESHOLD_MS || 500) > 0 && Number(__ENV.P95_THRESHOLD_MS || 500) <= 500) ||
  !(Number(__ENV.MAX_ERROR_RATE || 0.01) > 0 && Number(__ENV.MAX_ERROR_RATE || 0.01) <= 0.01)
) {
  throw new Error('C1 REST thresholds may be stricter, never looser than p95<500ms / errors<1%.');
}
// Setup and warm-up latency must not decide the measured REST SLO.
const thresholds = {
  'http_req_failed{phase:measured}': defaults.http_req_failed,
  'http_req_duration{phase:measured}': defaults.http_req_duration,
  'checks{phase:measured}': ['rate==1'],
};
for (const { name } of endpoints) {
  const filter = `endpoint:${name},phase:measured`;
  thresholds[`http_req_duration{${filter}}`] = defaults.http_req_duration;
  thresholds[`http_req_failed{${filter}}`] = defaults.http_req_failed;
  thresholds[`http_reqs{${filter}}`] = ['count>0'];
}
const scenarios = buildWarmupAndMeasuredScenarios({
  mode,
  warmupDuration: `${warmupSeconds}s`,
  stages,
});
scenarios.warmup.gracefulStop = '0s';
scenarios.measured.gracefulStop = '10s';

function assertTarget() {
  if (local) return;
  if (baseUrl !== 'https://argusai-staging.duckdns.org/api/v1') {
    throw new Error('Remote target must be the exact approved Staging API.');
  }
  if (__ENV.K6_SLOT_CONFIRMED !== 'C1') {
    throw new Error('Staging requires the reserved C1 slot: K6_SLOT_CONFIRMED=C1.');
  }
  const vn = new Date(Date.now() + 7 * 60 * 60 * 1000);
  const clockMinute = vn.getUTCHours() * 60 + vn.getUTCMinutes();
  // The allowed window crosses midnight: 00:00-00:49 belongs to the preceding slot day.
  const minute = clockMinute < 50 ? clockMinute + 1440 : clockMinute;
  const duration = stages.reduce((sum, stage) => {
    const match = /^(\d+)(s|m)$/.exec(stage.duration);
    if (!match) throw new Error('Only seconds/minutes durations are supported.');
    return sum + Number(match[1]) * (match[2] === 'm' ? 60 : 1);
  }, warmupSeconds + 60);
  if (minute < 425 || minute + Math.ceil(duration / 60) >= 1490) {
    throw new Error('Staging run must fit inside 07:05-00:50 Vietnam time.');
  }
  if (duration > 15 * 60 || stages.some((stage) => stage.target > 25)) {
    throw new Error('Staging exceeds the 15-minute / 25-VU C1 budget.');
  }
}
assertTarget();

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  setupTimeout: '45s',
  userAgent: 'CameraAI-k6-C1',
};

export function setup() {
  const data = setupAuth({ roles: ['caregiver', 'admin'], baseUrl });
  if (!local && data.provider !== 'cognito') {
    throw new Error('Remote C1 measurements require Cognito.');
  }
  // Fail before load if credentials are mapped to the wrong application roles.
  for (const endpoint of endpoints) {
    const response = http.get(`${baseUrl}${endpoint.path}`, {
      headers: authHeaders(data.tokens[endpoint.role]),
      tags: { endpoint: endpoint.name, phase: 'setup' },
      responseCallback: http.expectedStatuses(200),
      timeout: '10s',
    });
    if (response.status !== 200 || !validBody(response, endpoint.name)) {
      throw new Error(`Preflight failed for ${endpoint.name}: HTTP ${response.status}`);
    }
  }
  return data;
}

function validBody(response, name) {
  try {
    const body = response.json();
    if (name === 'auth_me') return body.role === 'CAREGIVER' && typeof body.id === 'string';
    if (name === 'household_ai_modules') {
      return ['m1Face', 'm2aFall', 'm3Fire', 'm4Zone', 'm5Wellness'].every(
        (key) => typeof body[key] === 'boolean',
      );
    }
    return (
      typeof body.counts === 'object' &&
      body.overallStatus === 'ok' &&
      Array.isArray(body.services) &&
      body.services.every((service) => service.status === 'ok')
    );
  } catch {
    return false;
  }
}

function readMix(data, phase) {
  for (const endpoint of endpoints) {
    const tags = { endpoint: endpoint.name, phase };
    const response = http.get(`${data.baseUrl}${endpoint.path}`, {
      headers: authHeaders(data.tokens[endpoint.role]),
      tags,
      timeout: '10s',
      responseCallback: http.expectedStatuses(200),
    });
    check(
      response,
      {
        'HTTP 200': (r) => r.status === 200,
        'correct role/schema': (r) => validBody(r, endpoint.name),
      },
      tags,
    );
  }
  sleep(Number(__ENV.K6_PACE_SECONDS || 1));
}
export function runWarmup(data) {
  readMix(data, 'warmup');
}
export function runMeasured(data) {
  readMix(data, 'measured');
}

const sharedSummary = createSummaryHandler({
  suiteId: 'PERF-C1',
  scriptName: '01-auth-household-perf.js',
});
export function handleSummary(data) {
  const outputs = sharedSummary(data);
  if (__ENV.K6_SUMMARY_OUT) {
    const report = JSON.parse(outputs[__ENV.K6_SUMMARY_OUT]);
    report.runId = __ENV.K6_RUN_ID || 'unassigned';
    report.measuredWindowSeconds = Math.max(0, data.state.testRunDurationMs / 1000 - warmupSeconds);
    report.phaseMetrics = Object.fromEntries(
      Object.entries(data.metrics).filter(([name]) => name.includes('{')),
    );
    report.notes =
      'Endpoint RPS = tagged http_reqs count / measuredWindowSeconds; includes ramps. /admin/overview invokes real smoke checks (storage PUT/GET/DELETE), not a DB-only read.';
    outputs[__ENV.K6_SUMMARY_OUT] = JSON.stringify(report, null, 2);
  }
  return outputs;
}
