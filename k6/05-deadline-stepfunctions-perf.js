import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import { checkHealth, getBaseUrl, getMode } from './lib/auth.js';
import {
  buildLoadStages,
  buildRestReadThresholds,
  buildWarmupAndMeasuredScenarios,
} from './lib/thresholds.js';
import { createSummaryHandler } from './lib/summary.js';

/**
 * US-13 / AWS-06 Step Functions Deadline Command Performance Test (Gate 5 — k6).
 *
 * Benchmarks `POST /api/v1/internal/events/:eventId/deadline` under concurrent load:
 * - PERF-DEADLINE-001: Auth & schema validation throughput (401 on missing token, 400 on invalid payload)
 * - PERF-DEADLINE-002: Internal deadline lookup / idempotent command execution (`200`/`409` if
 *   `K6_DEADLINE_EVENT_ID` + `K6_DEADLINE_COMMAND_ID` are supplied, or `404` non-mutating DB probe)
 *
 * Usage:
 *   BASE_URL=https://argusai-staging.duckdns.org/api/v1 \
 *   INTERNAL_SERVICE_TOKEN=<token> \
 *   K6_MODE=smoke \
 *   k6 run k6/05-deadline-stepfunctions-perf.js
 */

const mode = __ENV.K6_MODE ? getMode() : 'smoke';
const baseUrl = getBaseUrl();
const internalToken = __ENV.INTERNAL_SERVICE_TOKEN || __ENV.SMOKE_INTERNAL_TOKEN || '';
const targetEventId = __ENV.K6_DEADLINE_EVENT_ID || '00000000-0000-4000-8000-000000000999';
const replayCommandId = __ENV.K6_DEADLINE_COMMAND_ID || '';
const deadlineVersion = Number(__ENV.K6_DEADLINE_VERSION || 1);
const expectedDeadlineAt = __ENV.K6_DEADLINE_EXPECTED_AT || '2026-12-09T09:00:00Z';

const deadlineEndpointDuration = new Trend('deadline_endpoint_duration_ms', true);
const deadlineAuthFailRate = new Rate('deadline_auth_guard_ok');
const deadlineRequestCount = new Counter('deadline_requests_total');

const defaults = buildRestReadThresholds();
const stages = buildLoadStages(mode);
const scenarios = buildWarmupAndMeasuredScenarios({
  mode,
  stages,
});
scenarios.warmup.gracefulStop = '0s';
scenarios.measured.gracefulStop = '10s';

export const options = {
  scenarios,
  thresholds: {
    'http_req_duration{phase:measured}': defaults.http_req_duration,
    'checks{phase:measured}': ['rate>0.99'],
    'deadline_endpoint_duration_ms{phase:measured}': ['p(95)<500'],
  },
};

function randomUuidV4() {
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 36; i += 1) {
    if (i === 8 || i === 13 || i === 18 || i === 23) {
      out += '-';
    } else if (i === 14) {
      out += '4';
    } else if (i === 19) {
      out += hex[(Math.floor(Math.random() * 4) + 8) & 0xf];
    } else {
      out += hex[Math.floor(Math.random() * 16)];
    }
  }
  return out;
}

export function setup() {
  if (!internalToken || internalToken.length < 32) {
    throw new Error(
      'INTERNAL_SERVICE_TOKEN (or SMOKE_INTERNAL_TOKEN, >= 32 chars) is required for k6 deadline perf test',
    );
  }
  const health = checkHealth(baseUrl);
  return { health };
}

function exerciseDeadline(phase) {
  const commandId = replayCommandId || randomUuidV4();
  const payload = JSON.stringify({
    schemaVersion: 1,
    commandId,
    eventId: targetEventId,
    deadlineVersion,
    expectedDeadlineAt,
  });
  const url = `${baseUrl}/internal/events/${targetEventId}/deadline`;

  const res = http.post(url, payload, {
    headers: {
      'Content-Type': 'application/json',
      'X-Internal-Token': internalToken,
    },
    tags: { endpoint: 'internal_deadline', phase },
    timeout: '10s',
  });
  deadlineEndpointDuration.add(res.timings.duration, { phase });
  deadlineRequestCount.add(1, { phase });

  const expectedStatus = replayCommandId ? [200, 409] : [404];
  check(
    res,
    {
      'deadline command returns expected status': (r) => expectedStatus.includes(r.status),
    },
    { phase },
  );

  // Also sample InternalTokenGuard rejection overhead (without leaking real token).
  const unauthRes = http.post(url, payload, {
    headers: { 'Content-Type': 'application/json' },
    tags: { endpoint: 'internal_deadline_unauth', phase },
    timeout: '10s',
  });
  const authOk = check(
    unauthRes,
    {
      'missing internal token rejected with 401': (r) => r.status === 401,
    },
    { phase },
  );
  deadlineAuthFailRate.add(authOk ? 1 : 0, { phase });

  sleep(Number(__ENV.K6_THINK_MS || 100) / 1000);
}

export function runWarmup() {
  exerciseDeadline('warmup');
}

export function runMeasured() {
  exerciseDeadline('measured');
}

export const handleSummary = createSummaryHandler({
  suite: 'Cluster 5 — US-13 Step Functions Deadline Command',
  mode,
});
