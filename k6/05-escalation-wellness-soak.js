import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { authHeaders, getMode, setupAuth } from './lib/auth.js';
import {
  buildLoadStages,
  buildSoakThresholds,
  buildWarmupAndMeasuredScenarios,
} from './lib/thresholds.js';
import { createSummaryHandler } from './lib/summary.js';

/**
 * PERF-C5 — Cụm 5 (Phạm Công Sỹ): Escalation Rules, Notification Settings,
 * Wellness & 15-minute Staging Soak Test (read-only, zero SNS/Telegram spam).
 *
 * Modes (`K6_MODE`):
 * - `smoke`   : 5s warm-up + 25s @ 2 VUs (quick connectivity verification)
 * - `staging` : 15s warm-up + 30s ramp + 120s hold @ 15 VUs + 15s ramp-down (Load)
 * - `soak`    : 15s warm-up + 60s ramp + 15m hold @ 12 VUs + 30s ramp-down (Soak)
 */

const MODE = getMode();
const THINK_TIME = Number(__ENV.THINK_TIME || (MODE === 'soak' ? 0.5 : 0.3));
const DEFAULT_VUS = MODE === 'soak' ? 12 : MODE === 'staging' ? 15 : 2;
const TARGET_VUS = Number(__ENV.TARGET_VUS || DEFAULT_VUS);

const ENDPOINTS = [
  {
    name: 'escalation_rules',
    path: '/household/escalation-rules',
    validate: (r) => r.status === 200 && Array.isArray(r.json('data')),
  },
  {
    name: 'wellness_schedules',
    path: '/wellness-schedules',
    validate: (r) => r.status === 200 && Array.isArray(r.json('data')),
  },
  {
    name: 'wellness_checks',
    path: '/wellness-checks',
    validate: (r) => r.status === 200 && Array.isArray(r.json('data')),
  },
  {
    name: 'alert_delivery_email',
    path: '/account/alert-delivery/email',
    validate: (r) => r.status === 200 && typeof r.json('available') === 'boolean',
  },
  {
    name: 'alert_delivery_phone',
    path: '/account/alert-delivery/phone',
    validate: (r) => r.status === 200 && typeof r.json('callAvailable') === 'boolean',
  },
  {
    name: 'household_summary',
    path: '/household',
    validate: (r) => r.status === 200 && Boolean(r.json('settings')),
  },
];

const measuredDuration = new Trend('c5_measured_duration', true);
const measuredReqs = new Counter('c5_measured_reqs');
const measuredErrorRate = new Rate('c5_measured_error_rate');
const soakEarlyDuration = new Trend('c5_soak_early_duration', true);
const soakLateDuration = new Trend('c5_soak_late_duration', true);

const stages = buildLoadStages(MODE, { targetVUs: TARGET_VUS });

export const options = {
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  scenarios: buildWarmupAndMeasuredScenarios({
    mode: MODE,
    stages,
  }),
  thresholds: buildSoakThresholds({
    c5_measured_duration: [`p(95)<${Number(__ENV.P95_THRESHOLD_MS || 500)}`],
    c5_measured_error_rate: ['rate<0.01'],
    'http_req_duration{endpoint:escalation_rules,phase:measured}': ['p(95)<500'],
    'http_req_duration{endpoint:wellness_schedules,phase:measured}': ['p(95)<500'],
    'http_req_duration{endpoint:wellness_checks,phase:measured}': ['p(95)<500'],
    'http_req_duration{endpoint:alert_delivery_email,phase:measured}': ['p(95)<500'],
    'http_req_duration{endpoint:alert_delivery_phone,phase:measured}': ['p(95)<500'],
    'http_req_duration{endpoint:household_summary,phase:measured}': ['p(95)<500'],
  }),
};

export function setup() {
  const ctx = setupAuth({
    roles: ['caregiver'],
    probePath: '/household/escalation-rules',
    probeRole: 'caregiver',
  });
  return Object.assign(ctx, {
    startedAtMs: Date.now(),
  });
}

function hitEndpoint(data, ep, phase) {
  const res = http.get(`${data.baseUrl}${ep.path}`, {
    headers: authHeaders(data.tokens.caregiver),
    tags: { endpoint: ep.name, phase },
    timeout: '10s',
  });
  return res;
}

export function runWarmup(data) {
  const ep = ENDPOINTS[__ITER % ENDPOINTS.length];
  hitEndpoint(data, ep, 'warmup');
  sleep(THINK_TIME);
}

export function runMeasured(data) {
  const ep = ENDPOINTS[(__VU + __ITER) % ENDPOINTS.length];
  const res = hitEndpoint(data, ep, 'measured');
  const ok = check(res, {
    [`${ep.name} HTTP 200 & valid payload`]: (r) => ep.validate(r),
  });

  measuredDuration.add(res.timings.duration);
  measuredReqs.add(1);
  measuredErrorRate.add(!ok);

  // Track early vs late window latency to detect soak drift / memory leak
  const elapsedSec = (Date.now() - data.startedAtMs) / 1000;
  if (elapsedSec <= 300) {
    soakEarlyDuration.add(res.timings.duration);
  } else if (elapsedSec >= 600) {
    soakLateDuration.add(res.timings.duration);
  }

  sleep(THINK_TIME);
}

export default function (data) {
  runMeasured(data);
}

export const handleSummary = createSummaryHandler({
  suiteId: MODE === 'soak' ? 'PERF-C5-SOAK' : 'PERF-C5-LOAD',
  scriptName: 'k6/05-escalation-wellness-soak.js',
});
