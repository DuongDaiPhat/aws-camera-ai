import http from 'k6/http';
import { check, sleep } from 'k6';
import exec from 'k6/execution';
import { setupAuth, authHeaders, getBaseUrl, getMode } from './lib/auth.js';
import { buildRestReadThresholds } from './lib/thresholds.js';
import { createSummaryHandler } from './lib/summary.js';

const mode = __ENV.K6_MODE ? getMode() : 'smoke';
const baseUrl = getBaseUrl();
if (!/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/api\/v1$/.test(baseUrl)) {
  throw new Error('Argon2 burst is Local-only. Set BASE_URL to a loopback HTTP /api/v1 URL.');
}
if (!['smoke', 'demo', 'staging', 'soak', 'stress'].includes(mode)) {
  throw new Error('Unsupported K6_MODE.');
}
const levels = mode === 'smoke' ? [1] : [5, 15, 25];
const hold = mode === 'smoke' ? 5 : 20;
const warmup = 5;
const drain = 10;
const defaults = buildRestReadThresholds();
if (!(Number(__ENV.P95_THRESHOLD_MS || 500) > 0 && Number(__ENV.P95_THRESHOLD_MS || 500) <= 500)) {
  throw new Error('Local REST baseline requires p95<500ms or stricter.');
}
const thresholds = {};
const scenarios = {
  warmup: {
    executor: 'constant-vus',
    exec: 'runWarmup',
    vus: 1,
    duration: `${warmup}s`,
    gracefulStop: '0s',
    tags: { phase: 'warmup' },
  },
};
let offset = warmup;
for (const level of levels) {
  for (const endpoint of ['auth_me', 'auth_login']) {
    const filter = `endpoint:${endpoint},phase:measured,level:${level}`;
    thresholds[`http_reqs{${filter}}`] = ['count>0'];
    thresholds[`http_req_failed{${filter}}`] = ['rate<0.01'];
    thresholds[`checks{${filter}}`] = ['rate==1'];
    // Login is an exploratory CPU experiment, not a REST-read latency SLO.
    thresholds[`http_req_duration{${filter}}`] =
      endpoint === 'auth_me' ? defaults.http_req_duration : [];
    scenarios[`${endpoint}_${level}`] = {
      executor: 'constant-vus',
      exec: endpoint === 'auth_login' ? 'loginBurst' : 'readBaseline',
      vus: level,
      startTime: `${offset}s`,
      duration: `${hold}s`,
      gracefulStop: `${drain}s`,
      tags: { endpoint, phase: 'measured', level: String(level) },
    };
    offset += hold + drain;
  }
}
export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  setupTimeout: '30s',
  userAgent: 'CameraAI-k6-C1-Local-Argon2',
};
export function setup() {
  const data = setupAuth({ roles: ['caregiver'], baseUrl });
  if (data.provider !== 'jwt')
    throw new Error('Argon2 experiment requires Local AUTH_PROVIDER=jwt.');
  if (!__ENV.K6_CAREGIVER_EMAIL || !__ENV.K6_CAREGIVER_PASSWORD) {
    throw new Error('Local burst requires K6_CAREGIVER_EMAIL / K6_CAREGIVER_PASSWORD.');
  }
  return data;
}
function tags(endpoint, phase = 'measured') {
  const match = /_(\d+)$/.exec(exec.scenario.name);
  return { endpoint, phase, level: match ? match[1] : '1' };
}
function doRead(data, phase) {
  const labels = tags('auth_me', phase);
  const response = http.get(`${data.baseUrl}/auth/me`, {
    headers: authHeaders(data.tokens.caregiver),
    tags: labels,
    timeout: '20s',
    responseCallback: http.expectedStatuses(200),
  });
  let correct = false;
  try {
    correct = response.json('role') === 'CAREGIVER';
  } catch {
    // A non-JSON response is a failed assertion, never an implicit pass.
  }
  check(
    response,
    { 'baseline HTTP 200 and caregiver': (r) => r.status === 200 && correct },
    labels,
  );
}
export function runWarmup(data) {
  doRead(data, 'warmup');
  sleep(0.2);
}
export function readBaseline(data) {
  doRead(data);
  sleep(0.1);
}
export function loginBurst(data) {
  const labels = tags('auth_login');
  // This is the sole allowed repeated-login benchmark: real Argon2id on isolated Local.
  const jar = http.cookieJar();
  jar.clear(data.baseUrl);
  const response = http.post(
    `${data.baseUrl}/auth/login`,
    JSON.stringify({ email: __ENV.K6_CAREGIVER_EMAIL, password: __ENV.K6_CAREGIVER_PASSWORD }),
    {
      headers: { 'Content-Type': 'application/json' },
      tags: labels,
      timeout: '20s',
      responseCallback: http.expectedStatuses(200),
    },
  );
  let hasToken = false;
  try {
    hasToken = typeof response.json('accessToken') === 'string';
  } catch {
    // Capture schema failure without printing the response containing credentials/tokens.
  }
  check(response, { 'login HTTP 200 and token': (r) => r.status === 200 && hasToken }, labels);
  jar.clear(data.baseUrl);
  sleep(0.1);
}
const sharedSummary = createSummaryHandler({
  suiteId: 'PERF-C1-ARGON2-LOCAL',
  scriptName: '01-auth-argon2-local-burst.js',
});
export function handleSummary(data) {
  const outputs = sharedSummary(data);
  if (__ENV.K6_SUMMARY_OUT) {
    const report = JSON.parse(outputs[__ENV.K6_SUMMARY_OUT]);
    report.runId = __ENV.K6_RUN_ID || 'unassigned';
    report.holdSecondsPerScenario = hold;
    report.windowSecondsPerScenario = hold + drain;
    report.levels = levels;
    report.phaseMetrics = Object.fromEntries(
      Object.entries(data.metrics).filter(([name]) => name.includes('{')),
    );
    report.notes =
      'Baseline/login run sequentially at matching VUs. Reported endpoint RPS uses the allocated 30s window (20s acquisition + 10s drain/gap), not a steady-state capacity claim. Login p95 is exploratory with no approved latency SLO. CPU attribution needs docker stats; do not infer it from latency alone.';
    outputs[__ENV.K6_SUMMARY_OUT] = JSON.stringify(report, null, 2);
  }
  return outputs;
}
